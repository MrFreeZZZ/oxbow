import { HISTORY_FILE_ROW, type HistoryFilesViewport } from "./historyFiles";

/** A scrollable file list with its own viewport. History supplies its shared graph viewport. */
export function fileListViewport(rowHeight = HISTORY_FILE_ROW, layout?: () => unknown, padding?: () => number) {
  let node: HTMLDivElement | undefined;
  let top = $state(0);
  let height = $state(0);

  function measureScroll() {
    top = node?.scrollTop ?? 0;
  }

  function measureHeight() {
    height = node?.clientHeight ?? 0;
    measureScroll();
  }

  const view: HistoryFilesViewport = {
    get node() { return node; },
    get top() { return top; },
    get height() { return height; },
    get layout() { return layout ? [height, layout()] : height; },
    rowHeight,
    get scrollPadding() { return padding?.() ?? 0; },
    lists: new Map(),
    scrollTo(value) {
      if (!node) return;
      node.scrollTop = value;
      measureScroll();
    },
  };

  function attach(target: HTMLDivElement, enabled = true) {
    const observer = new ResizeObserver(measureHeight);
    let activeState = false;
    function update(active: boolean) {
      if (active === activeState) return;
      activeState = active;
      if (active) {
        node = target;
        observer.observe(target);
        target.addEventListener("scroll", measureScroll, { passive: true });
        measureHeight();
      } else {
        observer.disconnect();
        target.removeEventListener("scroll", measureScroll);
        if (node === target) node = undefined;
      }
    }
    update(enabled);
    return { update, destroy: () => update(false) };
  }

  function mount(target: HTMLDivElement) {
    return attach(target).destroy;
  }

  return { view, attach, mount };
}
