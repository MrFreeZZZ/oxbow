import { getContext, onMount, setContext, untrack } from "svelte";
import { createDiffHighlight } from "./diffHighlight";
import { reactiveSlot } from "./syntaxSlot.svelte";
import { nearNow, observeNear, scrollerOf } from "./Lazy.svelte";
import type { RepoScope } from "./repoScope";
import type { FileDiff } from "./types";
import { diffSyntaxTheme } from "./prefs.svelte";

const key = Symbol("diff highlighting");

export function provideDiffHighlight(scope: RepoScope) {
  setContext(key, createRepoDiffHighlight(scope));
}

export function diffHighlight(scope: RepoScope) {
  return getContext<ReturnType<typeof createRepoDiffHighlight>>(key) ?? createRepoDiffHighlight(scope);
}

function createRepoDiffHighlight(scope: RepoScope) {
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
    const theme = diffSyntaxTheme();
    untrack(() => {
      if (currentRepo !== repo) {
        repo = currentRepo;
        syntax.reset();
      }
      syntax.theme(theme);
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
    rangesFor: (diff: FileDiff) => syntax.rangesFor(diff, diffSyntaxTheme),
    watch(node: HTMLElement, shown: { diff: FileDiff; split: boolean }) {
      const root = scrollerOf(node);
      return untrack(() => {
        const update = (near: boolean) => syntax.attach(node, { ...shown, near });
        // Lazy draws ahead of the viewport, but offscreen files must not crowd visible files out of the tab cache.
        update(nearNow(node, root, 0));
        const stop = observeNear(node, root, update, 0);
        const stopScroll = root && watchScroll(root);
        return {
          update(next: typeof shown) {
            if (next.diff === shown.diff && next.split === shown.split) return;
            shown = next;
            untrack(() => update(nearNow(node, root, 0)));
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
