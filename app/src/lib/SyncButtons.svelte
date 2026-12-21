<script lang="ts">
  // Fetch, Pull and Push sit together in the toolbar: Fetch shows Activity's progress, and a
  // grey Pull or Push still answers a click, with why it can't run, under it.

  import LucideIcon from "./LucideIcon.svelte";
  import { useRepoScope } from "./repoScope";
  import { type ActivityItem } from "./activity.svelte";
  import ActivityPopover from "./ActivityPopover.svelte";
  import WhyPopover from "./WhyPopover.svelte";
  import { lane } from "./format";
  import type { RemoteContext, SyncBlock, SyncFix } from "./remote";
  import type { History } from "./types";

  const scope = useRepoScope();
  const { api, activity } = scope;

  let {
    history,
    color,
    remote,
    pullBlock,
    pushBlock,
    why = $bindable(),
    fetchButton = $bindable(),
    compact,
    onSync,
    onFixFetch,
    onRetryFetch,
    onReload,
    onFix,
  }: {
    history: History;
    color: number;
    remote: RemoteContext;
    /** Why Pull or Push can't run now, if it can't. */
    pullBlock: SyncBlock | null;
    pushBlock: SyncBlock | null;
    /** The grey Pull or Push button clicked last: its reason shows under it. */
    why: "pull" | "push" | null;
    fetchButton?: HTMLButtonElement;
    compact: boolean;
    onSync: (kind: "fetch" | "pull" | "push") => void;
    onFixFetch: (item: ActivityItem) => void;
    onRetryFetch: (item: ActivityItem) => void;
    onReload: () => void;
    /** The way out a reason offers, e.g. Publish… when the branch has no upstream to pull from. */
    onFix: (fix: SyncFix) => void;
  } = $props();

  const t = $derived(history.tracking);
  const whyBlock = $derived(why === "pull" ? pullBlock : why === "push" ? pushBlock : null);
  // Once the button can run again, its reason is gone for good.
  $effect(() => {
    if (why && !whyBlock) why = null;
  });
</script>

<div class="sync">
  <div class="group" role="group" aria-label="Sync with remote">
    <button
      class="toolbar-control fetch"
      bind:this={fetchButton}
      onclick={() => onSync("fetch")}
      oncontextmenu={(event) => {
        event.preventDefault();
        activity.open = !activity.open;
      }}
      aria-label={activity.running ? "Fetching, show Activity" : activity.problem ? "Fetch failed, show Activity" : "Fetch"}
      aria-haspopup="dialog"
      aria-expanded={activity.open}
      data-tooltip={activity.running
        ? `${activity.running.title} · click for Activity`
        : activity.problem
          ? `${activity.problem.sub} · click for Activity`
          : `Fetch from ${history.remotes.length > 1 ? "all remotes" : remote.remote} · right-click, or the repository menu, for Activity`}
    >
      {#if activity.running}
        <span class="ring" class:spin={activity.percent === null} aria-hidden="true">
          {#if activity.percent !== null}<LucideIcon name="circle" color="var(--sep)" />{/if}
          {#if activity.percent !== 0}
            {const percent = $derived(activity.percent ?? 78)}
            <span class="ring-fill" style:stroke-dasharray="{percent} {100 - percent}">
              <LucideIcon name="circle" color="var(--accent)" />
            </span>
          {/if}
        </span>
      {:else}
        <LucideIcon name="refresh-cw" />
        {#if activity.problem}<span class="dot"></span>{/if}
      {/if}
    </button>
    <!-- Grey when it can't run, but it still answers a click: with why, under it. -->
    <button
      class="toolbar-control"
      class:off={!!pullBlock}
      class:asking={why === "pull"}
      onclick={() => (pullBlock ? (why = why === "pull" ? null : "pull") : onSync("pull"))}
      aria-disabled={!!pullBlock}
      aria-haspopup={pullBlock ? "dialog" : undefined}
      aria-label={t?.behind && !t.rewritten ? `Pull ${t.behind} commits` : "Pull"}
      data-tooltip={why === "pull" ? undefined : pullBlock ? `${pullBlock.title} · click for more` : `Pull from ${t?.remote}/${t?.branch}`}
    >
      <!-- Old versions of commits rewritten here are nothing to pull. -->
      {#if !compact && t?.behind && !t.rewritten}<span class="count" style:color={lane(color)}>{t.behind}</span>{/if}
      <LucideIcon name="arrow-down" />
    </button>
    <button
      class="toolbar-control"
      class:off={!!pushBlock}
      class:asking={why === "push"}
      onclick={() => (pushBlock ? (why = why === "push" ? null : "push") : onSync("push"))}
      aria-disabled={!!pushBlock}
      aria-haspopup={pushBlock ? "dialog" : undefined}
      aria-label={t ? (t.ahead ? `Push ${t.ahead} commits` : "Push") : "Publish branch"}
      data-tooltip={why === "push" ? undefined : pushBlock ? `${pushBlock.title} · click for more` : t?.rewritten ? `Force push to ${t.remote}/${t.branch}: it has the old versions of commits you rewrote` : t && !t.gone ? `Push to ${t.remote}/${t.branch}` : `Publish ${history.head.branch} to ${remote.remote}`}
    >
      {#if !compact && t?.ahead}<span class="count" style:color={lane(color)}>{t.ahead}</span>{/if}
      <LucideIcon name="arrow-up" />
      {#if !compact && !t && history.head.branch && !remote.unread}<span class="count">Publish</span>{/if}
    </button>
  </div>
  <ActivityPopover fix={onFixFetch} retry={onRetryFetch} settings={() => ((activity.open = false), api.openSettings())} reload={onReload} />
  {#if whyBlock}
    {const block = $derived(whyBlock)}
    <WhyPopover title={block.title} body={block.body} fixes={block.fixes} onFix={(i) => onFix(block.fixes[i].fix)} onClose={() => (why = null)} />
  {/if}
</div>

<style>
  .group {
    display: flex;
    align-items: center;
  }
  .group button {
    gap: 2px;
  }
  .group button:disabled,
  .group button.off {
    opacity: 0.4;
  }
  .group button.off.asking {
    opacity: 0.55;
    background: var(--hover-wash);
  }
  .sync {
    position: relative;
    display: flex;
  }
  .fetch {
    position: relative;
  }
  .ring {
    display: grid;
    width: 18px;
    height: 18px;
    contain: layout paint;
    transform: rotate(-90deg);
  }
  .ring > :global(svg), .ring-fill {
    grid-area: 1 / 1;
  }
  .ring-fill {
    display: flex;
    transition: stroke-dasharray 0.2s;
  }
  /* Match the 78% arc of loader-circle without rotating a layer over the diff in WKWebView. */
  .ring.spin .ring-fill {
    animation: ring-spin 1.2s linear infinite;
  }
  @keyframes ring-spin {
    to {
      stroke-dashoffset: -100;
    }
  }
  .dot {
    position: absolute;
    top: 7px;
    right: 7px;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--orange);
  }
  .count {
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text);
  }
</style>
