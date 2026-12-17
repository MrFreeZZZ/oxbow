import { mac } from "./keys";
import { syntaxPalette } from "./syntaxPalette";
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
  const syntax = createDiffHighlight(scope.api.sourceBytes, { mac, slot: reactiveSlot });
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
    const stop = syntaxPalette.onReset(() => untrack(syntax.resetPalette));
    scope.filesChanged.add(syntax.refresh);
    return () => {
      stop();
      scope.filesChanged.delete(syntax.refresh);
      syntax.active(false);
      syntax.reset();
    };
  });

  return {
    needBlock(diff: FileDiff, split: boolean, limits: CodeLimits, node: HTMLElement) {
      const root = scrollerOf(node);
      // Avoid forcing layout while cached rows mount. Until the first observation,
      // measure only when the highlighter needs to fill its viewport cache.
      let visible: boolean | undefined;
      const release = syntax.need(diff, split, limits, () => visible ?? nearNow(node, root, 0));
      const stop = observeNear(node, root, (near) => {
        if (near === visible) return;
        visible = near;
        syntax.visibilityChanged();
      }, 0);
      return () => { stop(); release(); };
    },
    rangesFor: (diff: FileDiff) => syntax.rangesFor(diff, diffSyntaxTheme),
    watch(node: HTMLElement, shown: { diff: FileDiff; split: boolean; onNear?: (near: boolean) => void }) {
      const root = scrollerOf(node);
      return untrack(() => {
        let near: boolean;
        const attach = () => syntax.attach(node, { diff: shown.diff, split: shown.split, near });
        const update = (visible: boolean) => {
          near = visible;
          shown.onNear?.(near);
          attach();
        };
        update(nearNow(node, root));
        const stop = observeNear(node, root, update);
        const stopScroll = root && watchScroll(root);
        return {
          update(next: typeof shown) {
            const changed = next.diff !== shown.diff || next.split !== shown.split;
            const newListener = next.onNear !== shown.onNear;
            shown = next;
            if (newListener) untrack(() => shown.onNear?.(near));
            if (changed) untrack(attach);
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
