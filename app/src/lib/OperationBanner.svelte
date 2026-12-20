<script lang="ts">
  import LucideIcon, { type LucideName } from "./LucideIcon.svelte";
  import { actionIconNames } from "./icons";
  // Under the toolbar while a merge, rebase, cherry-pick or revert waits: what is going on, how
  // many conflicts are left, and the ways to finish or abort it.

  import type { Operation } from "./types";
  import { lane, plate, shortId, tint } from "./format";
  import { describe } from "./merge";

  let {
    op,
    color,
    resolving,
    onResolve,
    onAbort,
    onSkip,
    onContinue,
  }: {
    op: Operation;
    color: number;
    /** On the Conflicts screen rather than in History. */
    resolving: boolean;
    onResolve: () => void;
    onAbort: () => void;
    onSkip: () => void;
    onContinue: () => void;
  } = $props();

  const operationIcons: Record<Operation["kind"], LucideName> = {
    merge: actionIconNames.merge,
    squash: actionIconNames.merge,
    rebase: actionIconNames.rebase,
    cherryPick: actionIconNames.cherry,
    revert: actionIconNames.revert,
    stashApply: actionIconNames.pop,
    am: actionIconNames.patch,
  };
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const words = $derived(describe(op));
  const commits = $derived(op.kind === "merge" || op.kind === "squash");
  const stash = $derived(op.kind === "stashApply");
  const am = $derived(op.kind === "am");
  const finish = $derived(stash ? "Finish" : commits ? `Commit ${words.noun}` : am ? "Continue" : `Continue ${words.noun}`);
  const title = $derived(
    resolving || am
      ? words.title
      : op.kind === "squash" && !op.incoming
        ? `Squash merge in progress on ${op.branch ?? "HEAD"}`
        : `${words.noun} in progress: ${words.title.replace(/^\S+ /, "")}`,
  );
  const sub = $derived.by(() => {
    if (!resolving) {
      return op.conflicted
        ? `Git stopped on ${op.conflicted === 1 ? "a conflict" : "conflicts"}. Finish or abort the ${words.verb} before you switch branches, pull or push.`
        : am
          ? "No conflicts are left. Continue to apply the rest, or skip this patch."
          : `Every conflict is resolved. ${stash ? "Finish the apply" : commits ? `Commit the ${words.verb}` : `Continue the ${words.verb}`} to finish it.`;
    }
    const c = op.commit;
    switch (op.kind) {
      case "merge":
        return `Bringing in ${plural(op.incomingCount, "commit")} from ${op.incoming}`;
      case "squash":
        return op.incoming ? `All changes of ${op.incoming}, as one new commit` : "All changes of the squashed branch, as one new commit";
      case "rebase":
        return `${op.step ? `Commit ${op.step[0]} of ${op.step[1]}` : "Replaying"}${c ? `: ${shortId(c.id)} ${c.summary}` : ""}`;
      case "stashApply":
        return `${op.message ? `“${op.message}” · ` : ""}the stash stays in Stashes until you finish`;
      default:
        return c ? `${shortId(c.id)} ${c.summary}${c.authorName ? ` by ${c.authorName}` : ""}` : "";
    }
  });
</script>

<section
  class="banner"
  aria-label="{words.noun} in progress"
  style:background={tint(color, "soft")}
  style:border-color="color-mix(in srgb, {lane(color)} 30%, transparent)"
>
  <span class="tile" style:background={tint(color, "bar")} style:color={plate(color)}>
    <LucideIcon name={operationIcons[op.kind]} size={16} />
  </span>
  <span class="words">
    <span class="title">{title}</span>
    <span class="sub">{sub}</span>
  </span>
  {#if op.conflicted}
    <span class="left">{plural(op.conflicted, "file")} to resolve</span>
  {:else}
    <span class="done">All resolved</span>
  {/if}
  <button class="button" onclick={onAbort}>{stash ? "Undo Apply" : `Abort ${words.noun}`}</button>
  <!-- A patch git couldn't merge at all stops with no conflicts: Skip is the way past it. -->
  {#if (resolving && (op.kind === "rebase" || op.kind === "cherryPick" || am)) || (am && !op.conflicted)}
    <button class="button" onclick={onSkip}>{am ? "Skip Patch" : "Skip Commit"}</button>
  {/if}
  {#if !resolving && op.conflicted}
    <button class="button primary" onclick={onResolve}>Resolve Conflicts</button>
  {:else}
    <button class="button primary" disabled={op.conflicted > 0} data-tooltip={op.conflicted ? "Resolve every conflict first" : undefined} onclick={onContinue}>{finish}</button>
  {/if}
</section>

<style>
  .banner {
    margin: 0 12px 10px 12px;
    padding: 0 12px 0 14px;
    height: 58px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 12px;
    border-radius: var(--radius-xl);
    border: 0.5px solid;
  }
  .tile {
    width: 32px;
    height: 32px;
    flex-shrink: 0;
    border-radius: var(--radius-m);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .words {
    flex-grow: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .title {
    font-weight: 700;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sub {
    font-size: var(--text-small);
    color: var(--text2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .left,
  .done {
    font-size: var(--text-small);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .left {
    color: var(--orange);
  }
  .done {
    color: var(--green);
  }
  .button {
    min-width: 110px;
  }
</style>
