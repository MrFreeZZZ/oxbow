<script lang="ts">
  import { untrack } from "svelte";
  import Avatar from "../Avatar.svelte";
  import HistoryIcon from "../HistoryIcon.svelte";
  import LucideIcon from "../LucideIcon.svelte";
  import WorkingCopyPanel from "../WorkingCopyPanel.svelte";
  import { remoteCheckoutRequest, switchRequest } from "../branches";
  import { revealLabel } from "../changesMenu";
  import type { CommitFile } from "../commitFiles";
  import { diffScroll } from "../diffScroll";
  import { fullDate, lane, plate, shortId, tint } from "../format";
  import { commitBranch } from "../graph";
  import { workingFileAction } from "../openFile";
  import { openWorkingFile, watchWorkingFiles } from "../openFile.svelte";
  import { wholeByDefault } from "../prefs.svelte";
  import { useRepoScope } from "../repoScope";
  import { localBranchIndex } from "../sidebarLists";
  import type { History } from "../types";
  import FavoriteCommit from "./FavoriteCommit.svelte";
  import FavoriteHistory from "./FavoriteHistory.svelte";
  import FavoriteNote from "./FavoriteNote.svelte";
  import FavoriteStar from "./FavoriteStar.svelte";
  import { favoriteDisplay, linkedBranch, restoreFavoriteScroll, type CardActions, type Destination } from "./detail";
  import { branchKey, keyOf } from "./model";
  import type { FavoriteRow } from "./selectors";

  let { item, history, actions, narrow, toList, copy, reveal, retry, switchFile, reason, show,
    hidden, jump, scroll, onScroll, find }: {
    find: string | null;
    item: FavoriteRow;
    history: History;
    actions: CardActions;
    narrow: boolean;
    toList: () => void;
    copy: (text: string, done: string) => void;
    reveal: (id: string) => void;
    retry: () => void;
    switchFile: (item: FavoriteRow) => void;
    reason?: string;
    show: () => void;
    hidden: (id: string) => boolean;
    jump: (oid: string, destination: Destination) => void;
    scroll: number;
    onScroll: (top: number) => void;
  } = $props();

  const scope = useRepoScope();
  const { favorites, favoriteActions, nav, confirm } = scope;
  const { git } = favorites;
  const key = $derived(item.key);
  const identity = $derived(keyOf(key));
  const display = $derived(favoriteDisplay(favorites.displays, identity, untrack(wholeByDefault)));
  const head = $derived(history.head.commit);
  const headLabel = $derived(history.head.branch ?? (head ? shortId(head) : "No HEAD"));
  const status = $derived(item.fact?.status);
  const available = $derived(!reason && !item.removed);
  const selected = $derived(git.selected === item.id && scope.isActive());
  const oid = $derived(key.kind === "commit" ? key.oid : item.fact?.oid);
  const readable = $derived(key.kind === "commit" && (available || status === "outsideHistory") && favorites.validOid(key.oid));
  const row = $derived(oid ? actions.lookup(oid) : undefined);
  const color = $derived(row?.graph.color ?? actions.ctx.colorOf(key.kind === "branch" ? item.title : headLabel));
  const author = $derived(item.fact?.author ?? item.author);
  const when = $derived(item.fact?.commitTime ?? (key.kind === "commit" ? item.commitTime : undefined));
  const badge = $derived(row ? commitBranch(row.labels, row.graph.branch, history.remotes)?.name ??
    row.labels.find(label => label.kind === "local" || label.kind === "remote")?.name ?? row.graph.branch : null);
  const source = $derived(key.kind === "branch" && available
    ? history.refs.find(r => branchKey(r)?.ref === key.ref && r.target === oid) : undefined);
  const linked = $derived(source && linkedBranch(key, history.refs, favorites.index));
  const shared = $derived(linked && favorites.index.entryFor(branchKey(linked)!)?.id === item.id ? linked.name : undefined);
  const previous = $derived(status === "missing" && item.lastLinkedRef && favorites.refsReady
    ? history.refs.find(r => branchKey(r)?.ref === item.lastLinkedRef) : undefined);
  const current = $derived(source?.kind === "local" && history.head.branch === source.name);
  const checkoutReason = $derived.by(() => {
    if (!source) return reason;
    if (current) return "Already checked out";
    if (source.kind !== "remote") return;
    if (!source.remote || !source.name.startsWith(source.remote + "/")) return "Couldn’t verify this remote branch.";
    if (linked) return linked.name === history.head.branch ? "Already checked out" : undefined;
    const locals = localBranchIndex(history.refs);
    const short = source.name.slice(source.remote.length + 1);
    if (locals.trackedBy(source.remote, short)?.length || locals.byName.has(short)) return "Choose a local branch in the sidebar.";
  });
  const compareReason = $derived(current ? "Already checked out" : !head ? "There is no HEAD commit to compare." : undefined);
  const path = $derived(key.kind === "file" ? key.path : null);
  const statusOf = watchWorkingFiles(scope, () => path && available ? [path] : []);
  const working = $derived(workingFileAction(path ? statusOf(path) : undefined, false));
  const alternative = $derived(selected && status === "missing" && path ? git.alternative : null);
  let comparison = $state.raw<{ oid: string; file: CommitFile } | null>(null);

  function checkout() {
    if (!source || checkoutReason || !selected) return;
    const { ctx, run } = actions;
    if (source.kind === "local") void run(switchRequest(scope, ctx, source.name));
    else void run(remoteCheckoutRequest(scope, ctx, source, item.fact?.author ?? "", linked));
  }

  function focusBack(node: HTMLButtonElement) {
    if (untrack(() => scope.isActive() && !confirm.request)) node.focus({ preventScroll: true });
  }

  function rail(node: HTMLElement) {
    if (key.kind !== "commit") return;
    const action = diffScroll(node, color);
    return () => action.destroy();
  }

  // On return the initial DOM can be shorter than the saved position until later pages arrive.
  function restore(node: HTMLElement) {
    if (!selected && !item.removed) return;
    const saved = display;
    const top = untrack(() => saved.scroll || scroll);
    let waiting = top > 0;
    const observer = new ResizeObserver(restoreTop);
    function done() {
      waiting = false;
      observer.disconnect();
    }
    function restoreTop() {
      if (waiting && restoreFavoriteScroll(node, top)) done();
    }
    function remember() {
      if (waiting || !node.clientHeight || !scope.isActive()) return;
      saved.scroll = node.scrollTop;
      onScroll(saved.scroll);
    }
    if (waiting) {
      observer.observe(node.querySelector(".content")!);
      restoreTop();
    } else node.scrollTop = 0;
    node.addEventListener("scroll", remember);
    node.addEventListener("wheel", done);
    node.addEventListener("pointerdown", done);
    return () => {
      done();
      node.removeEventListener("scroll", remember);
      node.removeEventListener("wheel", done);
      node.removeEventListener("pointerdown", done);
    };
  }
</script>

{#if comparison && comparison.oid === oid && readable}
  <div class="working-comparison">
    <WorkingCopyPanel fullWidthOneSided commit={comparison.oid} summary={item.title}
      file={comparison.file} {color} version={actions.version} onClose={() => comparison = null}/>
  </div>
{:else}
  <div class={["scroll thin-scroll", { "diff-paint-contained": key.kind === "commit" }]} tabindex="-1"
    {@attach rail} {@attach restore}>
    <div class="content">
      <div class={["body", { commit: key.kind === "commit" }]}>
        {#if narrow}
          <button class="button small back" {@attach focusBack} onclick={toList}><LucideIcon name="chevron-left" size={14}/>Favorites</button>
        {/if}
        <div class="top">
          <div class="kind">
            {#if key.kind === "file"}
              <HistoryIcon path={key.path}/>File
            {:else}
              <LucideIcon name={key.kind === "commit" ? "git-commit-horizontal" : "git-branch"} color={lane(color)} size={16}/>
              {key.kind === "commit" ? "Commit" : "Branch"}
              {#if key.kind === "commit"}<code data-tooltip={key.oid}>{shortId(key.oid)}</code>{/if}
            {/if}
            <FavoriteStar target={item} id={item.id} removed={item.removed} {shared} {reveal}/>
          </div>
          {#if !item.removed}
            <button class="button quiet" disabled={!available} data-tooltip={reason} onclick={show}>
              <LucideIcon name={path ? "file-clock" : "history"} size={16}/>{path ? "Show File History" : "Show in History"}
            </button>
          {/if}
        </div>
        <h1>{item.title}</h1>
        <div class="meta">
          {#if reason}<LucideIcon name="triangle-alert" size={14}/>{reason}{/if}
          {#if key.kind === "commit"}
            {#if author}<Avatar login={author} size={19}/><span>{author}</span>{/if}
            {#if when != null}<span>{fullDate(when)}</span>{/if}
            {#if badge && available}
              <span class="badge" style:color={plate(color)} style:background={tint(color, "label")}>
                <LucideIcon name="git-branch" size={13}/>{badge}
              </span>
            {/if}
          {:else if key.kind === "branch"}
            {#if source}
              {current ? "HEAD" : source.kind === "remote" ? "Remote branch" : "Local branch"}
              {#if oid}<code data-tooltip={oid}>{shortId(oid)}</code>{/if}
              {#if author}<span>{author}</span>{/if}
              {#if when != null}<span>{fullDate(when)}</span>{/if}
              <div class="binding">Favorite saved on <b data-tooltip={key.ref}>{item.title}</b></div>
              {#if linked}
                <div class="binding">{source.kind === "remote" ? "Local branch" : "Upstream"}
                  <button class="button mini text" data-tooltip="Show in History" onclick={() => linked && jump(linked.target, "linked")}>
                    {linked.name}<LucideIcon name="arrow-right" size={12}/>
                  </button>
                </div>
              {:else if item.fact?.upstream}<span>Upstream · {item.fact.upstream}</span>{/if}
            {:else if previous}<span>Previously linked to {previous.name}</span>{/if}
          {:else}
            <LucideIcon name="git-branch" size={14}/>{headLabel}
          {/if}
        </div>
        {#if !item.removed && (key.kind !== "commit" || reason)}
          <div class="actions">
            {#if source && key.kind === "branch"}
              <button class="button small" disabled={!!checkoutReason} data-tooltip={checkoutReason} onclick={checkout}>Checkout</button>
              <button class="button small" disabled={!!compareReason} data-tooltip={compareReason ?? "Compare with " + headLabel}
                onclick={() => head && key.kind === "branch" && actions.compare(head, key.ref)}>Compare</button>
            {:else if path}
              {#if alternative}
                <button class="button small" disabled={git.loading} data-tooltip={"Checkout " + alternative.ref}
                  onclick={() => switchFile(item)}>Switch Branch · {alternative.ref.replace(/^refs\/heads\//, "")}</button>
              {/if}
              {#if available}
                <button class="button small" disabled={!!working.reason} data-tooltip={working.reason ?? working.label}
                  onclick={() => path && openWorkingFile(scope, path)}>Open File</button>
                <button class="button small" disabled={!!working.reason} data-tooltip={working.reason}
                  onclick={() => path && scope.api.revealFile(path).catch(err => confirm.fail(err))}>{revealLabel}</button>
              {/if}
              <button class="button small" onclick={() => path && copy(path, "Copied path.")}>Copy Path</button>
              {#if available && head}
                <button class="button small" onclick={() => head && nav.openBrowse(head, headLabel, path)}>Browse</button>
              {/if}
            {/if}
            {#if status === "missing" || status === "outsideHistory"}
              <button class="button small" onclick={() => favoriteActions.remove(item.id)}>Remove from Favorites</button>
            {/if}
            {#if status === "unknown" || !favorites.refsReady || (status === "missing" && git.error)}
              <button class="button small" onclick={retry}>Try Again</button>
            {/if}
          </div>
        {/if}
        <FavoriteNote entry={item} {hidden} {reveal}/>
        {#if available && selected && key.kind !== "commit"}
          {#key identity}
            <FavoriteHistory branch={key.kind === "branch"} {color} {display} {reveal} jump={id => jump(id, "related")}/>
          {/key}
        {/if}
      </div>
      {#if readable && selected && key.kind === "commit"}
        {#key key.oid}
          <FavoriteCommit id={key.oid} summary={item.title} {row} {color} {display} {find} {reveal} version={actions.version}
            onUnshallow={actions.unshallow} compare={file => comparison = { oid: key.oid, file }}
            split={row && actions.canSplit(row.id) ? path => row && actions.split(row, path) : null}/>
        {/key}
      {/if}
    </div>
  </div>
{/if}

<style>
  .scroll, .working-comparison { flex: 1; min-height: 0; min-width: 0; }
  .working-comparison { display: flex; flex-direction: column; }
  .scroll { --diff-first-file-top: 0px; overflow-y: auto; }
  .body { padding: 14px 18px 12px; }
  .commit { margin-left: calc(-1 * var(--diff-rail-inset)); padding-bottom: 0; }
  .back { margin-bottom: 12px; }
  .top, .kind, .meta, .badge, .binding, .actions { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
  .top { justify-content: space-between; }
  .kind, .meta, code { font-size: var(--text-small); color: var(--text2); }
  .meta { overflow-wrap: anywhere; row-gap: 5px; }
  .badge { gap: 4px; padding: 2px 6px; border-radius: var(--radius-s); font-weight: 500; max-width: 100%; }
  h1 { margin: 13px 0 9px; font-size: var(--text-title); line-height: 1.35; overflow-wrap: anywhere; user-select: text; }
  .binding { flex-basis: 100%; gap: 6px; }
  .binding b { font-weight: 500; color: var(--text); }
  .binding button { color: var(--accent-text); padding: 0 2px; max-width: 100%; height: auto; line-height: 1.55; overflow-wrap: anywhere; }
  .actions { gap: 6px; margin-top: 12px; }
  .actions button { max-width: 100%; white-space: normal; height: auto; min-height: 26px; overflow-wrap: anywhere; line-height: 1.4; }
  code { font-family: var(--mono); user-select: text; }
</style>
