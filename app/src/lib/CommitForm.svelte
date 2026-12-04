<script lang="ts">
  // The commit form above the files and diff: the summary and description, Amend, and Commit with
  // why it is grey and the way out when there is one.

  import { stagedPathInList } from "./changelists";
  import { useRepoScope } from "./repoScope";
  import { tick } from "svelte";
  import { commitRecovery } from "./changes";
  import { commitFooterText, conflictStatus, NO_COMMIT_FILES } from "./changesView";
  import type { Draft } from "./commitDrafts.svelte";
  import { type Part } from "./confirm.svelte";
  import { lane, plate, tint } from "./format";
  import { shortcut } from "./keys";
  import { prefs } from "./prefs.svelte";
  import { isImeEscape, pressed } from "./shortcuts";
  import { browsing, splitMessage, stepMessage } from "./messageHistory";
  import type { Changelist, FileChange, HistoryRow } from "./types";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import WhyNote from "./WhyNote.svelte";

  const scope = useRepoScope();
  const { api, confirm } = scope;

  let {
    draft,
    branch,
    color,
    head,
    locked = null,
    staged,
    unstaged,
    conflicted,
    amendedCount,
    stage,
    onChanged,
    onResolve,
    lists = null,
    listFiles = [],
    compact = false,
    empty = $bindable(false),
    operationInProgress = false,
    blockCommit = false,
    onOpen,
  }: {
    /** The repository's commit message, which outlives the panel. */
    draft: Draft;
    branch: string | null;
    color: number;
    /** The checked-out commit, for Amend. */
    head: HistoryRow | null;
    /** The protected branch whose last commit is already pushed: Amend stays off. */
    locked?: string | null;
    staged: FileChange[];
    unstaged: FileChange[];
    conflicted: FileChange[];
    /** Files the amended commit will have: its own and the staged ones. */
    amendedCount: number;
    /** Stage All, when nothing is staged yet. */
    stage: (files: FileChange[]) => unknown;
    /** Called after the commit was made. */
    onChanged: () => void;
    /** Opens the Conflicts screen. */
    onResolve?: () => void;
    /** The changelists, one of which Commit can take instead of the staged changes; null until read. */
    lists?: Changelist[] | null;
    /** Each changelist with its files. */
    listFiles?: { list: Changelist; files: FileChange[] }[];
    /** Start collapsed when the file list is hidden. */
    compact?: boolean;
    empty?: boolean;
    operationInProgress?: boolean;
    /** An index action is still running or the files and changelists are being refreshed. */
    blockCommit?: boolean;
    /** Called when opening the collapsed editor or selecting a target in the open form. */
    onOpen?: (context: { compact: boolean; changelist: string | null }) => void;
  } = $props();

  let expanded = $state<boolean>();
  const formOpen = $derived(expanded ?? !compact);
  let closedButton = $state<HTMLButtonElement>();
  let closedStatus = $state<HTMLSpanElement>();

  export async function openForm(select = false) {
    const opening = !formOpen;
    expanded = true;
    if (opening && !empty) onOpen?.({ compact, changelist: target?.id ?? null });
    await tick();
    summaryBox?.focus();
    if (select) summaryBox?.select();
  }

  async function collapseForm() {
    expanded = false;
    descOpen = false;
    summaryFocused = false;
    await tick();
    if (scope.isActive()) (closedButton ?? closedStatus)?.focus();
  }

  /** The changelist Commit takes, while it is there. */
  const target = $derived(draft.changelist ? (lists?.find((l) => l.id === draft.changelist) ?? null) : null);
  const targetFiles = $derived(target ? (listFiles.find((g) => g.list.id === target.id)?.files ?? []) : []);
  // A list deleted, or committed and gone, gives Commit back to the staged changes.
  $effect(() => {
    if (draft.changelist && lists && !lists.some((l) => l.id === draft.changelist)) draft.changelist = null;
  });

  /** Commit takes changelist `id` (null: the staged changes). An empty summary gets the list's
   *  name, and one that only had the name of the list before follows the new pick. */
  export function pickList(id: string | null, focus = false) {
    const changed = empty || draft.changelist !== id;
    empty = false;
    const own = draft;
    const before = own.changelist ? lists?.find((l) => l.id === own.changelist)?.name : undefined;
    const named = !!before && own.summary === before && !own.description.trim();
    const name = id ? lists?.find((l) => l.id === id)?.name : undefined;
    own.changelist = id;
    if (!own.amend && name && (named || !own.summary.trim())) own.summary = name;
    else if (named) own.summary = "";
    if (changed && formOpen) onOpen?.({ compact, changelist: id });
    if (focus) void openForm(true);
  }

  let menu = $state<{ x: number; y: number; entries: MenuEntry[] } | null>(null);
  let targetButton = $state<HTMLButtonElement>();

  function closeTargets() {
    menu = null;
    if (scope.isActive()) targetButton?.focus();
  }

  function pickEmpty() {
    if (draft.amend) turnOffAmend();
    draft.changelist = null;
    empty = true;
  }

  /** What Commit takes: the staged changes, one changelist, or zero files. */
  function openTargets(event: MouseEvent) {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const count = (n: number) => (n === 1 ? "1 file" : `${n} files`);
    const entries: MenuEntry[] = [
      { kind: "header", label: "Commit" },
      { kind: "item", label: "Staged Changes", icon: target || empty ? menuIcons.stage : menuIcons.good, detail: count(staged.length), run: () => pickList(null) },
      ...listFiles.map(
        (g): MenuEntry => ({
          kind: "item",
          label: g.list.name,
          icon: target?.id === g.list.id ? menuIcons.good : menuIcons.changelist,
          detail: g.files.length ? count(g.files.length) : "No changes",
          off: !g.files.length && target?.id !== g.list.id,
          run: () => pickList(g.list.id),
        }),
      ),
      { kind: "item", label: "Without Changes", icon: empty ? menuIcons.good : menuIcons.commit, off: emptyBlocked, run: pickEmpty },
    ];
    menu = { x: box.left, y: box.bottom + 4, entries };
  }

  const branchPart = $derived<Part>(branch ? { branch, color } : { code: "HEAD" });
  /** Edits to tracked files, and new files git does not track yet, for Stage All. */
  const tracked = $derived(unstaged.filter((f) => f.status !== "untracked"));
  const untracked = $derived(unstaged.filter((f) => f.status === "untracked"));

  /** Settings › Git › Subject line guide; 0 hides the counter. */
  const SUMMARY_LIMIT = $derived(prefs.get("oxbow.commit.subjectGuide"));

  // Amend replaces the commit it was turned on for. Once HEAD moves (another branch, a commit made
  // elsewhere), it turns off, with the old commit's message if it was not edited.
  $effect(() => {
    if (draft.amend && head && (head.id !== draft.amendOn || locked)) turnOffAmend();
  });

  const oneLine = (text: string) => text.replace(/[\r\n\u2028\u2029]+/g, " ");
  const summary = $derived(oneLine(draft.summary));
  const subject = $derived(summary.trim());
  const message = $derived([subject, draft.description.trim()].filter(Boolean).join("\n\n"));
  const emptyBlocked = $derived(operationInProgress || conflicted.length > 0);
  const stagedOverlap = $derived(target ? stagedPathInList(staged, targetFiles) : undefined);
  const canCommit = $derived(
    !blockCommit && !!subject && conflicted.length === 0 &&
      (empty ? !emptyBlocked : (target ? targetFiles.length > 0 && !stagedOverlap : staged.length > 0 || (draft.amend && !!head)) && (!draft.amend || head?.id === draft.amendOn)),
  );
  let summaryBox = $state<HTMLTextAreaElement>();
  let summaryFocused = $state(false);
  const missingSummary = "A commit needs a summary";
  const footerStatus = $derived(commitFooterText({
    staged: staged.length, amend: draft.amend, amendedCount, empty, conflicted: conflicted.length, summary,
    changelist: target ? { name: target.name, files: targetFiles.length } : null,
  }));
  /** Why Commit is grey, over it, with the way out when there is one. */
  const commitHint = $derived.by((): { text: string; warn?: boolean; fix?: { label: string; run: () => void } } | null => {
    if (conflicted.length) {
      return {
        text: conflictStatus(conflicted.length),
        warn: true,
        fix: onResolve ? { label: "Resolve…", run: onResolve } : undefined,
      };
    }
    if (empty && emptyBlocked) return { text: "Finish the current Git operation first", warn: true };
    if (target && !targetFiles.length) return { text: `“${target.name}” has no changes`, fix: { label: "Commit Staged", run: () => pickList(null) } };
    if (stagedOverlap) return { text: `Unstage changes in ${stagedOverlap} to commit this changelist.`, warn: true };
    if (!empty && !target && !staged.length && !draft.amend) {
      if (!unstaged.length) return { text: "No changes to commit" };
      // Edits first: new files, listed apart, are staged by their own list's Stage All.
      const pool = tracked.length ? tracked : untracked;
      return { text: "Nothing staged yet", fix: { label: pool.length === 1 ? "Stage 1 File" : `Stage All ${pool.length} Files`, run: () => stage(pool) } };
    }
    if (!subject && !summaryFocused) {
      return { text: missingSummary, fix: { label: "Write It", run: () => summaryBox?.focus() } };
    }
    return null;
  });

  async function commit() {
    if (!canCommit) return;
    const list = target;
    const files = empty ? 0 : list ? targetFiles.length : staged.length;
    const pushed = draft.amend && head && !head.unpushed;
    const action = { kind: "commit" as const, message, amend: draft.amend, signOff: draft.signOff, ...(empty ? { empty: true } : list ? { changelist: list.id } : {}) };
    const where = branch ?? "HEAD";
    const fileWord = `${files} ${files === 1 ? "file" : "files"}`;
    // Staged files of other lists stay staged for the next commit.
    const stays = list && staged.some((f) => !targetFiles.some((t) => t.path === f.path)) ? " The staged changes of other files stay staged." : "";
    const done = await confirm.run({
      title: draft.amend
        ? list
          ? `Amend the last commit on ${where} with “${list.name}”?`
          : `Amend the last commit on ${where}?`
        : list
          ? `Commit “${list.name}” to ${where}?`
          : empty ? `Commit without changes to ${where}?` : `Commit ${fileWord} to ${where}?`,
      body: draft.amend
        ? amendBody(files, list)
        : list
          ? ["Makes the commit ", { quote: subject }, " on ", branchPart, " with the changes of the changelist ", { quote: list.name }, ` (${fileWord}).${stays}`]
          : ["Makes the commit ", { quote: subject }, " on ", branchPart, empty ? " without changing any files." : " with the staged changes."],
      icon: "commit",
      button: draft.amend ? "Amend" : "Commit",
      note: pushed ? "The last commit is already pushed. After amending, pushing will need --force-with-lease." : undefined,
      status: `Committing to ${where}…`,
      past: draft.amend ? `Amended the last commit on ${where}` : list ? `Committed “${list.name}” to ${where}` : empty ? `Committed without changes to ${where}` : `Committed ${fileWord} to ${where}`,
      recover: (failure) => commitRecovery(failure, action, subject, where),
      action,
    });
    if (done) {
      draft.summary = "";
      draft.description = "";
      draft.amend = false;
      draft.amendOn = null;
      draft.prefilled = "";
      draft.changelist = null;
      empty = false;
      // The new commit is the newest message.
      messages = null;
      shownAt = -1;
      if (compact) void collapseForm();
      onChanged();
    }
  }

  function amendBody(files: number, list: Changelist | null = null): Part[] {
    const last = { quote: head?.summary ?? "" };
    const reworded = subject !== (head?.summary ?? "");
    if (list) {
      const what: Part[] = ["the changes of ", { quote: list.name }];
      if (!reworded) return ["Adds ", ...what, " to the last commit ", last, " on ", branchPart, ". The message stays the same."];
      return ["Replaces the last commit ", last, " on ", branchPart, " with ", { quote: subject }, ", adding ", ...what, "."];
    }
    if (!files) return ["Rewords the last commit ", last, " on ", branchPart, " to ", { quote: subject }, ". Its changes stay the same."];
    if (!reworded) return ["Adds the staged changes to the last commit ", last, " on ", branchPart, ". The message stays the same."];
    return ["Replaces the last commit ", last, " on ", branchPart, " with ", { quote: subject }, ", adding the staged changes."];
  }

  /** Amend starts from the last commit's message; turning it off again drops that message if it was not edited. */
  async function toggleAmend() {
    if (draft.amend) return turnOffAmend();
    if (!head) return;
    const own = draft;
    own.amend = true;
    own.amendOn = head.id;
    if (!own.summary.trim() && !own.description.trim()) {
      const detail = await api.commitDetail(head.id).catch(() => null);
      if (detail && own.amend && own.amendOn === detail.id && !own.summary.trim()) {
        own.summary = oneLine(detail.summary);
        own.description = detail.body;
        own.prefilled = [own.summary.trim(), own.description.trim()].filter(Boolean).join("\n\n");
      }
    }
  }

  function turnOffAmend() {
    const prefilled = draft.prefilled && message === draft.prefilled;
    draft.amend = false;
    draft.amendOn = null;
    if (prefilled) {
      draft.summary = "";
      draft.description = "";
    }
    draft.prefilled = "";
  }

  let summaryWidth = $state(0);
  let descBox = $state<HTMLTextAreaElement>();
  let descWidth = $state(0);
  let descOpen = $state(false);
  const descFolded = $derived(!draft.description && !descOpen && !draft.amend);

  function fitText(box: HTMLTextAreaElement) {
    const scroll = box.scrollTop;
    box.style.height = "0px";
    box.style.height = `${box.scrollHeight + box.offsetHeight - box.clientHeight}px`;
    box.scrollTop = scroll;
  }

  $effect(() => {
    summary;
    if (summaryBox && summaryWidth) fitText(summaryBox);
  });
  $effect(() => {
    draft.description;
    descFolded;
    if (descBox && descWidth) fitText(descBox);
  });

  function onSummaryInput(event: Event & { currentTarget: HTMLTextAreaElement }) {
    const box = event.currentTarget;
    if (event instanceof InputEvent && event.isComposing) {
      fitText(box);
      return;
    }
    const value = oneLine(box.value);
    if (value !== box.value) {
      const start = oneLine(box.value.slice(0, box.selectionStart)).length;
      const end = oneLine(box.value.slice(0, box.selectionEnd)).length;
      const direction = box.selectionDirection;
      box.value = value;
      box.setSelectionRange(start, end, direction);
    }
    if (draft.summary === value) fitText(box);
    else draft.summary = value;
  }

  function onSummaryBeforeInput(event: InputEvent) {
    if (!event.isComposing && (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph")) {
      event.preventDefault();
    }
  }

  /** The room for the buttons under the commit form, and what the fix and Commit side by side take. */
  let actionsWidth = $state(0);
  let buttonsWidth = $state(0);

  function onFormKey(event: KeyboardEvent) {
    if (isImeEscape(event)) {
      event.stopPropagation();
      return;
    }
    if (event.key !== "Escape" || event.defaultPrevented || confirm.request ||
        document.querySelector('[role="menu"]:not([inert] *)')) return;
    event.preventDefault();
    void collapseForm();
  }

  function onCommitKey(event: KeyboardEvent) {
    if (!event.isComposing && event.keyCode !== 229 && pressed("commitNow", event)) {
      event.preventDefault();
      commit();
    }
  }

  /** Your latest commit messages, read on the first ↑, and which one the box shows (-1: none). */
  let messages: string[] | null = null;
  let shownAt = -1;
  function onSummaryKey(event: KeyboardEvent) {
    onCommitKey(event);
    const by = pressed("previousMessage", event) ? 1 : pressed("nextMessage", event) ? -1 : 0;
    // Amend starts from the last commit's message, which these keys would replace.
    if (!by || event.isComposing || event.keyCode === 229 || draft.amend || !browsing(messages ?? [], shownAt, draft)) return;
    event.preventDefault();
    const own = draft;
    const step = (list: string[]) => {
      const next = stepMessage(list, shownAt, by, own);
      if (next === null || own !== draft) return;
      shownAt = next;
      const shown = next === -1 ? { summary: "", description: "" } : splitMessage(list[next]);
      own.summary = shown.summary;
      own.description = shown.description;
    };
    if (messages) step(messages);
    else
      api.recentMessages().then(
        (list) => {
          messages = list;
          step(list);
        },
        () => {},
      );
  }

</script>

{#if !formOpen}
  <div class="commit-bar">
    <span class="bar-status" class:warn={conflicted.length > 0} title={footerStatus} bind:this={closedStatus} tabindex="-1">{footerStatus}</span>
    {#if conflicted.length}
      {#if onResolve}<button class="button small" bind:this={closedButton} onclick={onResolve}>Resolve…</button>{/if}
    {:else}
      <button class="button small primary" bind:this={closedButton} aria-expanded="false" onclick={() => openForm()}>Commit…</button>
    {/if}
  </div>
{:else}
<!-- svelte-ignore a11y_no_noninteractive_element_interactions (Escape is handled for the controls inside the group.) -->
<div class="commit" role="group" aria-label="Commit" onkeydown={onFormKey} style:--focus-ring={`0 0 0 1px color-mix(in srgb, ${lane(color)} 40%, transparent)`} style:background={tint(color)} style:border-color={`color-mix(in srgb, ${lane(color)} 40%, transparent)`}>
  <div class="editor">
    <div class="row top">
      <span class="grow to"
          >Commit <button class="target" class:list={!!target || empty} bind:this={targetButton} onclick={openTargets} aria-haspopup="menu" aria-expanded={!!menu} aria-label="What to commit" data-has-changelists={lists?.length ? "" : undefined}
            >{empty ? "Without Changes" : (target?.name ?? "Staged")}<svg class="icon" viewBox="0 0 16 16"><path d="M4.5 6.5 8 10l3.5-3.5" /></svg></button
          > to <b title={branch ?? "detached HEAD"} style:color={plate(color)}>{branch ?? "detached HEAD"}</b></span
        >
      <span class="switches">
        <button class="amend" role="switch" aria-checked={draft.signOff} onclick={() => (draft.signOff = !draft.signOff)} title="End the message with Signed-off-by and your name and email (git commit --signoff); stays on for this repository">
          Sign-off
          <span class="switch" class:on={draft.signOff}><span class="knob"></span></span>
        </button>
        <button class="amend" role="switch" aria-checked={draft.amend} onclick={toggleAmend} disabled={empty || !head || !!locked} title={empty ? "Without Changes makes a new commit" : locked ? `${locked} is protected and its last commit is already pushed: make a new commit, or revert it from its menu` : "Replace the last commit instead of adding a new one"}>
          Amend
          <span class="switch" class:on={draft.amend}><span class="knob"></span></span>
        </button>
      </span>
    </div>
    <div class="message">
      <div class="summary">
        <textarea
          aria-label="Commit summary"
          placeholder={`Summary (${shortcut("previousMessage") || "↑"} history)`}
          title="{shortcut("previousMessage") || "↑"} and {shortcut("nextMessage") || "↓"} bring back your past messages"
          rows="1"
          bind:this={summaryBox}
          bind:clientWidth={summaryWidth}
          value={summary}
          onkeydown={onSummaryKey}
          onbeforeinput={onSummaryBeforeInput}
          oninput={onSummaryInput}
          oncompositionend={onSummaryInput}
          onfocus={() => (summaryFocused = true)}
          onblur={() => (summaryFocused = false)}
          spellcheck="true"
        ></textarea>
        {#if SUMMARY_LIMIT}<span class="counter" class:over={summary.length > SUMMARY_LIMIT}>{summary.length}/{SUMMARY_LIMIT}</span>{/if}
      </div>
      <textarea
        aria-label="Commit description"
        placeholder="Description"
        rows="1"
        class="description"
        class:folded={descFolded}
        bind:this={descBox}
        bind:clientWidth={descWidth}
        bind:value={draft.description}
        onkeydown={onCommitKey}
        onfocus={() => (descOpen = true)}
        onblur={() => (descOpen = false)}
      ></textarea>
    </div>
  </div>
  <div class="bottom">
    {#if commitHint}<WhyNote text={commitHint.text} warn={commitHint.warn} />{/if}
    {#snippet goLabel()}{draft.amend ? "Amend" : "Commit"} {#if shortcut("commitNow")}<span class="keys">{shortcut("commitNow")}</span>{/if}{/snippet}
    <div class="row actions" bind:clientWidth={actionsWidth}>
      {#if commitHint?.fix}
        <!-- The fix and Commit side by side, unseen, to tell whether they fit on one line. -->
        <div class="buttons measure" aria-hidden="true" inert bind:offsetWidth={buttonsWidth}>
          <span class="button">{commitHint.fix.label}</span>
          <span class="button collapse">Collapse</span>
          <span class="button primary go">{@render goLabel()}</span>
        </div>
        <div class="buttons" class:column={buttonsWidth > actionsWidth}>
          <button class="button" onclick={commitHint.fix.run}>{commitHint.fix.label}</button>
          <button class="button collapse" aria-expanded="true" onclick={collapseForm}>Collapse</button>
          <button class="button primary go" onclick={commit} disabled={!canCommit} title={commitHint.text}>{@render goLabel()}</button>
        </div>
      {:else}
        {#if !commitHint}
          <span class="staged-count" class:empty-status={empty}
            >{empty ? NO_COMMIT_FILES
              : target ? `${targetFiles.length} ${targetFiles.length === 1 ? "file" : "files"}`
              : draft.amend ? (staged.length ? `${amendedCount} ${amendedCount === 1 ? "file" : "files"}` : "Message only")
              : `${staged.length} ${staged.length === 1 ? "file" : "files"} staged`}</span
          >
        {/if}
        <button class="button collapse" aria-expanded="true" onclick={collapseForm}>Collapse</button>
        <button class="button primary go" onclick={commit} disabled={!canCommit} title={commitHint?.text ?? (!subject ? missingSummary : undefined)}>{@render goLabel()}</button>
      {/if}
    </div>
  </div>
</div>
{/if}

{#if menu}
  <Menu x={menu.x} y={menu.y} label="What to commit" entries={menu.entries} onClose={closeTargets} />
{/if}

<style>
  .commit-bar {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    height: 40px;
    padding-inline: var(--space-3);
    border-bottom: 1px solid var(--sep);
    color: var(--text2);
    font-size: var(--text-small);
  }
  .bar-status {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .bar-status.warn {
    color: var(--orange);
  }
  /* The commit, as a card in the branch color, as «this commit» is in a commit's chain. */
  .commit {
    min-height: 0;
    margin: var(--space-2) var(--space-3);
    padding: var(--space-2) var(--space-3);
    border: 1px solid transparent;
    border-radius: var(--radius-m);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .editor, .message, .bottom {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
  }
  .editor {
    min-height: 0;
    overflow-y: auto;
    margin: -1px;
    padding: 1px;
  }
  .editor > *, .bottom {
    flex-shrink: 0;
  }
  @container changes-panel (width >= 780px) {
    .commit {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 316px;
      grid-template-areas: "message target" "message bottom";
      align-content: start;
      grid-template-rows: auto minmax(0, 1fr);
      gap: var(--space-2) var(--space-4);
    }
    .editor {
      display: contents;
    }
    .message {
      grid-area: message;
      min-height: 0;
      overflow-y: auto;
      padding-inline-end: var(--space-4);
      border-inline-end: 1px solid var(--sep);
    }
    .top {
      grid-area: target;
      justify-content: flex-start;
    }
    .top .to {
      flex-basis: 100%;
    }
    .bottom {
      grid-area: bottom;
    }
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  /* Where the commit goes keeps its line: the switches move under it when both don't fit. */
  .top {
    flex-wrap: wrap;
    justify-content: flex-end;
    row-gap: 6px;
  }
  .top .to {
    flex: 1 0 auto;
    max-width: 100%;
  }
  .switches {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .to {
    font-size: var(--text-caption);
    color: var(--text2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .to b {
    font-weight: 600;
  }
  /* A quiet capsule for the commit target. */
  .target {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    max-width: 160px;
    height: 20px;
    padding: 0 6px 0 8px;
    border-radius: var(--radius-s);
    background: var(--field);
    font: inherit;
    font-weight: 600;
    color: var(--text);
    vertical-align: middle;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .target.list {
    color: var(--accent-ink);
    background: var(--accent-quiet);
  }
  .target .icon {
    width: 10px;
    height: 10px;
    flex-shrink: 0;
    stroke-width: 1.8;
  }
  .staged-count {
    font-size: var(--text-small);
    color: var(--text2);
    white-space: nowrap;
  }
  .empty-status {
    min-width: 0;
    white-space: normal;
  }
  .amend {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: var(--text-small);
    flex-shrink: 0;
  }
  .amend:disabled {
    opacity: 0.5;
  }
  .switch {
    position: relative;
    width: 28px;
    height: 16px;
    border-radius: var(--radius-pill);
    background: var(--switch-off);
    transition: background-color 0.15s;
  }
  .switch.on {
    background: var(--accent);
  }
  .knob {
    position: absolute;
    left: 2px;
    top: 2px;
    width: 12px;
    height: 12px;
    border-radius: var(--radius-pill);
    background: #fff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: transform 0.15s;
  }
  .switch.on .knob {
    transform: translateX(12px);
  }
  .summary {
    display: flex;
    align-items: flex-start;
    gap: var(--space-2);
    padding: 0 var(--space-3);
    border-radius: var(--radius-m);
    background: var(--win);
    border: 0.5px solid var(--glass-border);
  }
  .summary:focus-within {
    box-shadow: var(--focus-ring);
  }
  .summary textarea {
    flex-grow: 1;
    min-width: 0;
    min-height: 33px;
    max-height: 72px;
    max-height: clamp(44px, 11cqh, 72px);
    padding: 7px 0;
    border: 0;
    background: transparent;
    font-weight: 600;
    box-shadow: none;
  }
  .counter {
    padding-top: var(--space-2);
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .counter.over {
    color: var(--orange);
  }
  textarea {
    resize: none;
    min-width: 0;
    border-radius: var(--radius-m);
    background: var(--win);
    border: 0.5px solid var(--glass-border);
    outline: 0;
    font: inherit;
    line-height: 1.45;
    color: var(--text);
    overflow-wrap: anywhere;
  }
  .description {
    padding: 7px var(--space-3);
    min-height: 52px;
    max-height: 116px;
    max-height: clamp(52px, 15cqh, 116px);
  }
  /* Empty and not written in: one line, as tall as the summary. */
  .description.folded {
    min-height: 34px;
    overflow: hidden;
  }
  textarea::placeholder {
    color: var(--text2);
    font-weight: 400;
  }
  .actions {
    position: relative;
  }
  /* A fix, such as Stage All 10 Files, is as big as Commit beside it. */
  .actions .button {
    height: 32px;
    padding: 0 var(--space-4);
    min-width: 96px;
  }
  .go {
    margin-left: auto;
    gap: 8px;
  }
  .actions .collapse {
    margin-left: auto;
    min-width: 0;
    padding-inline: var(--space-2);
  }
  .buttons .collapse, .collapse + .go {
    margin-left: 0;
  }
  .buttons {
    display: flex;
    gap: 8px;
    margin-left: auto;
  }
  .buttons .go {
    margin-left: 0;
  }
  /* Too wide for one line, a long fix stands over Commit, both as wide as the wider one, on the right. */
  .buttons.column {
    display: grid;
    grid-template-columns: max-content;
    justify-items: stretch;
  }
  .buttons.measure {
    position: absolute;
    top: 0;
    right: 0;
    width: max-content;
    visibility: hidden;
    pointer-events: none;
  }

  .keys {
    font-size: var(--text-caption);
    font-weight: 500;
    opacity: 0.85;
  }
  .grow {
    flex-grow: 1;
    min-width: 0;
  }
</style>
