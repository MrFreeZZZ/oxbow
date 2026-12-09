import { lane } from "./format.ts";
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
  button.title = "Go to the Top of the Diff";
  button.hidden = true;

  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M8 13V3.5M3.5 8 8 3.5 12.5 8");
  svg.append(path);

  button.append(svg);
  return button;
}

/** One navigation rail for the entire scrolling diff, including lazy blocks in every file. */
export function diffScroll(root: HTMLElement, color: number) {
  root.classList.add("diff-scroll", "thin-scroll");
  const endAnchor = diffEndAnchor(root);
  const anchor = document.createElement("div");
  anchor.className = "diff-rail-anchor";
  const rail = document.createElement("nav");
  rail.className = "diff-rail";
  rail.style.setProperty("--diff-rail-color", lane(color));
  rail.setAttribute("aria-label", "Changes in this diff");
  const topButton = createDiffTopButton();
  anchor.append(rail, topButton);
  root.prepend(anchor);

  type Mark = { element: HTMLElement; button: HTMLButtonElement; top: number; bottom: number; inset: number };
  type FileRange = { element: HTMLElement; top: number; bottom: number; headerHeight: number };
  let marks: Mark[] = [];
  let files: FileRange[] = [];
  let frame = 0;
  let dirty = true;
  let focused = 0;
  let measuredEnd = 0;
  let hovered: Mark | null = null;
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

  function hidePreview() {
    clearTimeout(dismissTimer);
    if (!hovered) return;
    hovered.button.removeAttribute("aria-describedby");
    hovered = null;
    preview.hidden = true;
    rail.classList.remove("previewing");
    for (const mark of marks) mark.button.style.removeProperty("--mark-width");
  }

  function dismissSoon() {
    clearTimeout(dismissTimer);
    dismissTimer = setTimeout(hidePreview, 160);
  }

  function showPreview(mark: Mark) {
    clearTimeout(dismissTimer);
    hovered?.button.removeAttribute("aria-describedby");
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
    const index = marks.indexOf(mark);
    marks.forEach((item, i) => item.button.style.setProperty("--mark-width", `${Math.max(8, 32 - Math.abs(i - index) * 6)}px`));
    const box = mark.button.getBoundingClientRect();
    const width = preview.offsetWidth;
    const height = preview.offsetHeight;
    const left = box.right + 12;
    preview.style.left = `${Math.max(8, Math.min(left, window.innerWidth - width - 8))}px`;
    preview.style.top = `${Math.max(8, Math.min(box.top + box.height / 2 - height / 2, window.innerHeight - height - 8))}px`;
  }

  function schedule(measure = false) {
    dirty ||= measure;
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

  function positionTop() {
    const paddingRight = parseFloat(getComputedStyle(root).paddingRight) || 0;
    const { top, right } = diffTopPlacement(root.clientHeight, paddingRight);
    topButton.style.top = `${top}px`;
    topButton.style.right = `${right}px`;
  }

  function syncTop(top: number) {
    if (top <= 0) clearScrollingToTop();
    const showTop = shouldShowDiffTop(top);
    topButton.hidden = !showTop;
    rail.hidden = marks.length === 0;
    anchor.hidden = marks.length === 0 && !showTop;
  }

  function syncStuck(top: number) {
    for (const file of files) {
      const stuck = isFileHeaderStuck(top, file.top, file.bottom, file.headerHeight);
      if (stuck) file.element.dataset.stuck = "";
      else delete file.element.dataset.stuck;
    }
  }

  function jump(mark: Mark) {
    endAnchor.cancel();
    clearScrollingToTop();
    // Read the position afresh: mounting a lazy block can correct its estimated height.
    const top = mark.element.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
    root.scrollTo({ top: Math.max(0, top - mark.inset), behavior: "instant" });
  }

  const resized = new ResizeObserver(() => schedule(true));
  const observed = new Set<Element>();
  resized.observe(root);
  function measure() {
    const end = root.scrollHeight - root.clientHeight;
    if (end > measuredEnd && !scrollingToTop) endAnchor.sync(measuredEnd);
    measuredEnd = end;
    const elements = [...root.querySelectorAll<HTMLElement>("[data-diff-change]")];
    const fileElements = [...root.querySelectorAll<HTMLElement>("section.file")];
    const old = new Map(marks.map(mark => [mark.element, mark]));
    const view = root.getBoundingClientRect();
    const scrollTop = root.scrollTop;
    const nextObserved = new Set<Element>([...elements, ...fileElements]);
    const unstuck = files.filter(({ element }) => !nextObserved.has(element)).map(({ element }) => element);
    const heights = new Map<Element, number>();
    files = [];
    for (const file of fileElements) {
      const headerHeight = file.querySelector("header")?.getBoundingClientRect().height ?? 0;
      heights.set(file, headerHeight);
      if (file.classList.contains("shut")) {
        unstuck.push(file);
        continue;
      }
      const box = file.getBoundingClientRect();
      const top = box.top - view.top + scrollTop;
      files.push({ element: file, top, bottom: top + box.height, headerHeight });
    }
    for (const element of observed) if (!nextObserved.has(element)) resized.unobserve(element);
    for (const element of nextObserved) if (!observed.has(element)) resized.observe(element);
    observed.clear();
    for (const element of nextObserved) observed.add(element);
    marks = elements.map(element => {
      let mark = old.get(element);
      if (!mark) {
        const button = document.createElement("button");
        button.type = "button";
        mark = { element, button, top: 0, bottom: 0, inset: 0 };
        const target = mark;
        button.addEventListener("click", () => jump(target));
        button.addEventListener("pointerenter", () => { if (!escaped) showPreview(target); });
        button.addEventListener("pointerleave", dismissSoon);
        button.addEventListener("focus", () => {
          escaped = false;
          focused = marks.indexOf(target);
          for (const item of marks) item.button.tabIndex = item === target ? 0 : -1;
          showPreview(target);
        });
        button.addEventListener("blur", dismissSoon);
      }
      const box = element.getBoundingClientRect();
      mark.top = box.top - view.top + scrollTop;
      mark.bottom = mark.top + box.height;
      const file = element.closest("section.file");
      mark.inset = file ? heights.get(file) ?? 0 : 0;
      return mark;
    });
    for (const element of unstuck) delete element.dataset.stuck;
    for (const { element, button } of marks) button.setAttribute("aria-label", element.dataset.diffChange ?? "Change");
    // Preserve focused buttons across lazy mounting and geometry updates.
    const wanted = new Set(marks.map(mark => mark.button));
    for (const child of [...rail.children]) if (!wanted.has(child as HTMLButtonElement)) child.remove();
    marks.forEach((mark, i) => {
      if (rail.children[i] !== mark.button) rail.insertBefore(mark.button, rail.children[i] ?? null);
    });
    focused = Math.min(focused, Math.max(0, marks.length - 1));
    marks.forEach((mark, i) => (mark.button.tabIndex = i === focused ? 0 : -1));
    if (hovered && !marks.includes(hovered)) hidePreview();
    rail.hidden = marks.length === 0;
    positionTop();
    rail.style.maxHeight = `${Math.max(0, root.clientHeight - 16)}px`;
    rail.style.top = `${Math.max(8, (root.clientHeight - rail.offsetHeight) / 2)}px`;
  }

  function update() {
    frame = 0;
    if (dirty) {
      dirty = false;
      measure();
    }
    const top = root.scrollTop;
    const bottom = top + root.clientHeight;
    syncTop(top);
    syncStuck(top);
    let first: Mark | undefined;
    for (const mark of marks) {
      const visible = mark.bottom > top + mark.inset && mark.top < bottom;
      mark.button.classList.toggle("visible", visible);
      if (visible && !first) first = mark;
    }
    // A long rail can scroll independently; keep the visible change in reach unless in use.
    if (first && !rail.matches(":hover, :focus-within")) {
      const y = first.button.offsetTop;
      if (y < rail.scrollTop || y + first.button.offsetHeight > rail.scrollTop + rail.clientHeight) rail.scrollTop = y - rail.clientHeight / 2;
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
    rail.scrollTop = marks[next].button.offsetTop - rail.clientHeight / 2;
    jump(marks[next]);
  }

  const changed = new MutationObserver(records => {
    // ResizeObserver measures the hunks when drawing rows or adding colors changes their height.
    if (records.some(({ target, type }) => !anchor.contains(target)
      && (type !== "childList" || !(target instanceof Element && target.closest(".lazy"))))) schedule(true);
  });
  changed.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-diff-change"] });
  const onScroll = () => {
    if (scrollingToTop && root.scrollTop <= 0) clearScrollingToTop();
    if (!scrollingToTop) endAnchor.sync();
    hidePreview();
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
  schedule(true);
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
      for (const file of files) delete file.element.dataset.stuck;
      files = [];
      anchor.remove();
      root.classList.remove("diff-scroll", "thin-scroll");
    },
  };
}
