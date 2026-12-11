import { getContext, onMount, setContext, untrack } from "svelte";
import { createDiffHighlight } from "./diffHighlight";
import { reactiveSlot } from "./syntaxSlot.svelte";
import { nearNow, observeNear, scrollerOf } from "./Lazy.svelte";
import type { RepoScope } from "./repoScope";
import type { FileDiff } from "./types";
import { diffSyntaxTheme } from "./prefs.svelte";
import { watchScrollPosition } from "./diffScroll";
import type { CodeLimits } from "./diffSyntax";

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
      watched = { users: 0, stop: watchScrollPosition(root, syntax.scrolled) };
      scrollers.set(root, watched);
    }
    watched.users++;
    return () => {
      if (--watched.users) return;
      watched.stop();
      scrollers.delete(root);
    };
  }

  $effect.pre(() => {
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
    needBlock(diff: FileDiff, split: boolean, limits: CodeLimits, node: HTMLElement) {
      const root = scrollerOf(node);
      let visible = nearNow(node, root, 0);
      const release = syntax.need(diff, split, limits, () => visible);
      const stop = observeNear(node, root, (near) => {
        if (near === visible) return;
        visible = near;
        syntax.visibilityChanged();
      }, 0);
      return () => { stop(); release(); };
    },
    rangesFor: (diff: FileDiff) => syntax.rangesFor(diff, diffSyntaxTheme),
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
