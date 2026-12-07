import { onMount, untrack } from "svelte";
import { createDiffHighlight } from "./diffHighlight";
import type { SyntaxSlot } from "./diffSyntax";
import { nearNow, observeNear, scrollerOf } from "./Lazy.svelte";
import type { RepoScope } from "./repoScope";
import type { FileDiff } from "./types";

export function diffHighlight(scope: RepoScope) {
  const syntax = createDiffHighlight(scope.api.sourceBytes, { slot: reactiveSlot });
  const scrollers = new Map<Element, { users: number; stop: () => void }>();
  let repo = scope.nav.repo;

  function watchScroll(root: Element) {
    let watched = scrollers.get(root);
    if (!watched) {
      let top = root.scrollTop;
      const onScroll = () => {
        if (top === root.scrollTop) return;
        top = root.scrollTop;
        syntax.scrolled();
      };
      root.addEventListener("scroll", onScroll, { passive: true });
      watched = { users: 0, stop: () => root.removeEventListener("scroll", onScroll) };
      scrollers.set(root, watched);
    }
    watched.users++;
    return () => {
      if (--watched.users) return;
      watched.stop();
      scrollers.delete(root);
    };
  }

  $effect(() => {
    const currentRepo = scope.nav.repo;
    const active = scope.isActive();
    untrack(() => {
      if (currentRepo !== repo) {
        repo = currentRepo;
        syntax.reset();
      }
      syntax.active(active);
    });
  });

  onMount(() => {
    scope.filesChanged.add(syntax.refresh);
    return () => {
      scope.filesChanged.delete(syntax.refresh);
      syntax.active(false);
      syntax.reset();
    };
  });

  return {
    need: syntax.need,
    rangesFor: syntax.rangesFor,
    watch(node: HTMLElement, shown: { diff: FileDiff; split: boolean }) {
      const root = scrollerOf(node);
      return untrack(() => {
        const update = (near: boolean) => syntax.attach(node, { ...shown, near });
        update(nearNow(node, root));
        const stop = observeNear(node, root, update);
        const stopScroll = root && watchScroll(root);
        return {
          update(next: typeof shown) {
            if (next.diff === shown.diff && next.split === shown.split) return;
            shown = next;
            untrack(() => update(nearNow(node, root)));
          },
          destroy() {
            stop();
            stopScroll?.();
            syntax.attach(node);
          },
        };
      });
    },
  };
}

/** A missing block has its own signal before the worker sends the first result for it. */
function reactiveSlot<T>(): SyntaxSlot<T> {
  let value = $state.raw<T | undefined>();
  return {
    get value() { return value; },
    set value(next) { value = next; },
  };
}
