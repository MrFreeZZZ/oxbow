<script lang="ts">
  // The commit form above the files and diff: the summary and description, Amend, and Commit with
  // why it is grey and the way out when there is one.

  import LucideIcon from "./LucideIcon.svelte";
  import { stagedPathInList } from "./changelists";
  import { useRepoScope } from "./repoScope";
  import { tick } from "svelte";
  import { commitRecovery } from "./changes";
  import { commitFilePaths, commitFilePreview, commitFileTooltip, commitFooterText, conflictStatus, NO_COMMIT_FILES } from "./changesView";
  import { saveDraft, initializeTemplate, unchangedTemplate, type Draft } from "./commitDrafts.svelte";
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
    lastFiles,
    stageOffer,
    hidden,
    filtering,
    revealCommit,
    repo,
    pushed,
    pushBlocked,
    onPush,
    onChanged,
    onResolve,
    lists = null,
    listFiles = [],
    compact = false,
    empty = $bindable(false),
    operationInProgress = false,
    blockCommit = false,
    onOpen,
    onShowTarget,
    formOpen = $bindable(false),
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
    lastFiles: FileChange[];
    stageOffer: { label: string; run: () => void } | "multiple" | null;
    hidden: string | null;
    filtering: boolean;
    revealCommit: () => void;
    repo: string;
    pushed: boolean | null;
    pushBlocked: string | null;
    onPush: (repo: string, branch: string, previous: string | null) => void;
    /** Called after the commit was made. */
    onChanged: () => void;
    /** Opens the Conflicts screen. */
    onResolve?: () => void;
    /** The changelists, one of which Commit can take instead of the staged changes; null until read. */
    lists?: Changelist[] | null;
    /** Each changelist with its files. */
    listFiles?: { list: Changelist; files: FileChange[] }[];
    /** The form shares the full-width diff column. */
    compact?: boolean;
    empty?: boolean;
    operationInProgress?: boolean;
    /** An index action is still running or the files and changelists are being refreshed. */
    blockCommit?: boolean;
    /** Called when opening the collapsed editor or selecting a target in the open form. */
    formOpen?: boolean;
    onOpen?: (context: { compact: boolean; changelist: string | null }) => void;
    /** Jumps the diff column to the commit target (Staged or the selected changelist). */
    onShowTarget?: () => void;
  } = $props();

  let closedButton = $state<HTMLButtonElement>();
  let closedStatus = $state<HTMLSpanElement>();

  $effect(() => {
    let live = true;
    const own = draft;
    void initializeTemplate(own, api.commitTemplate, () => live && formOpen && !empty && scope.isActive() && own === draft);
    return () => { live = false; };
  });

  export async function openForm(select = false) {
    const opening = !formOpen;
    formOpen = true;
    if (opening && !empty) onOpen?.({ compact, changelist: target?.id ?? null });
    await tick();
    summaryBox?.focus();
    if (select) summaryBox?.select();
  }

  async function collapseForm() {
    formOpen = false;
    summaryFocused = false;
    await tick();
    if (scope.isActive()) (closedButton ?? closedStatus)?.focus();
  }

  /** The changelist Commit takes, while it is there. */
  const target = $derived(draft.changelist ? (lists?.find((l) => l.id === draft.changelist) ?? null) : null);
  const targetFiles = $derived(target ? (listFiles.find((g) => g.list.id === target.id)?.files ?? []) : []);
  // A list deleted, or committed and gone, gives Commit back to the staged changes.
  $effect(() => {
    if (draft.changelist && lists && !lists.some((l) => l.id === draft.changelist)) {
      changeHistoryTarget();
      draft.changelist = null;
    }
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
    if (name && !own.amend) discardUnchangedTemplate();
    if (changed) changeHistoryTarget();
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
    discardUnchangedTemplate();
    changeHistoryTarget();
    draft.changelist = null;
    empty = true;
  }

  /** What Commit takes: the staged changes, one changelist, or zero files. */
  export function openTargets() {
    if (!targetButton) return;
    const box = targetButton.getBoundingClientRect();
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
  /** Settings › Git › Subject line guide; 0 hides the counter. */
  const SUMMARY_LIMIT = $derived(prefs.get("oxbow.commit.subjectGuide"));

  // Amend replaces the commit it was turned on for. Once HEAD moves (another branch, a commit made
  // elsewhere), it turns off, with the old commit's message if it was not edited.
  $effect(() => {
    if (draft.amend && head && (head.id !== draft.amendOn || locked)) turnOffAmend();
  });

  const oneLine = (text: string) => text.replace(/[\r\n\u2028\u2029]+/g, " ");
  const summary = $derived(oneLine(draft.summary));
  const commitPaths = $derived(empty ? [] : target ? targetFiles.map(f => f.path)
    : commitFilePaths(staged, draft.amend ? lastFiles : []));
  const amendedCount = $derived(commitPaths.length);
  const subject = $derived(summary.trim());
  const message = $derived([subject, draft.description.trim()].filter(Boolean).join("\n\n"));
  const templateNeedsEdit = $derived(unchangedTemplate(draft, message));
  const templateHint = "Edit the template to write your commit message.";

  function discardUnchangedTemplate() {
    if (!templateNeedsEdit) return;
    draft.summary = "";
    draft.description = "";
    draft.template = null;
  }

  const emptyBlocked = $derived(operationInProgress || conflicted.length > 0);
  const stagedOverlap = $derived(target ? stagedPathInList(staged, targetFiles) : undefined);
  const canCommit = $derived(
    !blockCommit && !!subject && !templateNeedsEdit && conflicted.length === 0 &&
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
      if (stageOffer === "multiple") return { text: "Use Stage Selected in each group to add its changes." };
      if (stageOffer) return { text: "Nothing staged yet", fix: stageOffer };
      if (filtering) return { text: "No files to stage in this view", fix: { label: "Show All", run: revealCommit } };
      return { text: "Choose a changelist to commit or stage files from its group." };
    }
    if (templateNeedsEdit) return { text: templateHint };
    if (!subject && !summaryFocused) {
      return { text: missingSummary, fix: { label: "Write It", run: () => summaryBox?.focus() } };
    }
    return null;
  });
  const readyText = $derived(
    empty ? NO_COMMIT_FILES
      : target ? `${targetFiles.length} ${targetFiles.length === 1 ? "file" : "files"}`
      : draft.amend ? (staged.length ? `${amendedCount} ${amendedCount === 1 ? "file" : "files"}` : "Message only")
      : `${staged.length} ${staged.length === 1 ? "file" : "files"} staged`,
  );
  const readyIcon = $derived(
    empty ? "git-commit-horizontal"
      : draft.amend ? "pencil"
      : target ? "list-checks"
      : "square-check",
  );
  const filePreview = $derived(commitFilePreview(commitPaths));
  const statusTooltip = $derived(
    commitPaths.length
      ? commitFileTooltip(commitPaths, target ? `Files in “${target.name}”:` : draft.amend ? "Files in the amended commit:" : "Staged files for this commit:")
      : readyText,
  );

  async function commit(andPush = false) {
    if (!canCommit || (andPush && (pushBlocked || !branch || draft.amend))) return;
    const destination = andPush && branch ? { repo, branch, previous: head?.id ?? null } : null;
    const own = draft;
    const folder = repo;
    const list = target;
    const files = empty ? 0 : list ? targetFiles.length : staged.length;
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
      note: !draft.amend || pushed === false ? undefined : pushed
        ? "A remote branch contains this commit. Pushing the amended commit may require --force-with-lease."
        : "If this commit is already on a remote branch, pushing the amended commit may require --force-with-lease.",
      status: `Committing to ${where}…`,
      past: draft.amend ? `Amended the last commit on ${where}` : list ? `Committed “${list.name}” to ${where}` : empty ? `Committed without changes to ${where}` : `Committed ${fileWord} to ${where}`,
      recover: (failure) => commitRecovery(failure, action, subject, where),
      action,
    });
    // A successful recovery can be Unstage File instead of a commit.
    if (done && confirm.ran?.kind !== "commit") {
      onChanged();
      return;
    }
    if (done) {
      own.summary = "";
      own.description = "";
      own.amend = false;
      own.amendOn = null;
      own.prefilled = "";
      own.changelist = null;
      own.template = null;
      own.templateChecked = false;
      saveDraft(folder, own);
      if (own !== draft) return;
      empty = false;
      // The new commit is the newest message.
      resetMessageHistory();
      if (destination) onPush(destination.repo, destination.branch, destination.previous);
      else onChanged();
    }
  }

  function amendBody(files: number, list: Changelist | null = null): Part[] {
    const last = { quote: head?.summary ?? "" };
    const reworded = subject !== (head?.summary ?? "");
    const body: Part[] = ["Replaces the last commit ", last, " on ", branchPart];
    if (reworded) body.push(" with ", { quote: subject });
    else if (draft.prefilled && message !== draft.prefilled) body.push(" with an updated description");
    if (list) body.push(", adding the changes of ", { quote: list.name });
    else if (files) body.push(", adding the staged changes");
    else body.push(" without changing its files");
    body.push(".");
    return body;
  }

  /** Amend starts from the last commit's message; turning it off again drops that message if it was not edited. */
  async function toggleAmend() {
    if (draft.amend) return turnOffAmend();
    if (!head) return;
    discardUnchangedTemplate();
    changeHistoryTarget();
    const own = draft;
    own.amend = true;
    own.amendOn = head.id;
    if (!own.summary.trim() && !own.description.trim()) {
      const detail = await api.commitDetail(head.id).catch(() => null);
      if (detail && own.amend && own.amendOn === detail.id && !own.summary.trim() && !own.description.trim()) {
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
    if (descBox && descWidth) fitText(descBox);
  });

  function onSummaryInput(event: Event & { currentTarget: HTMLTextAreaElement }) {
    draft.templateChecked = true;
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
  let messagesLoading: Promise<string[]> | null = null;
  let shownAt = -1;
  const blankMessage = { summary: "", description: "" };
  let beforeHistory = blankMessage;
  let historyVersion = 0;

  function resetHistoryPosition() {
    historyVersion++;
    shownAt = -1;
    beforeHistory = blankMessage;
  }

  function resetMessageHistory() {
    resetHistoryPosition();
    messages = null;
    messagesLoading = null;
  }

  $effect(() => {
    draft;
    return resetMessageHistory;
  });

  function changeHistoryTarget() {
    if (beforeHistory !== blankMessage) draft.template = null;
    resetHistoryPosition();
  }

  function historyShowsTemplate() {
    return templateNeedsEdit && !browsing(messages ?? [], shownAt, draft);
  }

  function onSummaryKey(event: KeyboardEvent) {
    onCommitKey(event);
    const by = pressed("previousMessage", event) ? 1 : pressed("nextMessage", event) ? -1 : 0;
    if (by === -1 && shownAt === -1) return;
    // Amend starts from the last commit's message, which these keys would replace.
    if (!by || event.isComposing || event.keyCode === 229 || draft.amend || !browsing(messages ?? [], shownAt, historyShowsTemplate() ? blankMessage : draft)) return;
    event.preventDefault();
    const own = draft;
    const version = historyVersion;
    own.templateChecked = true;
    const step = (list: string[]) => {
      if (own !== draft || own.amend || version !== historyVersion) return;
      const template = historyShowsTemplate();
      const next = stepMessage(list, shownAt, by, template ? blankMessage : own);
      if (next === null) return;
      if (template) beforeHistory = { summary: own.summary, description: own.description };
      else if (!own.summary.trim() && !own.description.trim()) beforeHistory = blankMessage;
      shownAt = next;
      const shown = next === -1 ? beforeHistory : splitMessage(list[next]);
      if (next === -1) beforeHistory = blankMessage;
      own.summary = shown.summary;
      own.description = shown.description;
    };
    if (messages) step(messages);
    else {
      const request = messagesLoading ??= api.recentMessages();
      void request.then(
        (list) => {
          if (own !== draft) return;
          if (messagesLoading === request) {
            messages = list;
            messagesLoading = null;
          }
          step(list);
        },
        () => { if (messagesLoading === request) messagesLoading = null; },
      );
    }
  }

</script>

{#if !formOpen}
  <div class="commit-bar" style:background={tint(color, "head")}>
    <span class={["bar-status", { warn: conflicted.length > 0 }]} data-tooltip={footerStatus} bind:this={closedStatus} tabindex="-1">{footerStatus}</span>
    {#if conflicted.length}
      {#if onResolve}<button class="button small" bind:this={closedButton} onclick={onResolve}>Resolve…</button>{/if}
    {:else}
      <button class="button small primary open-commit" bind:this={closedButton} aria-expanded="false" aria-label="Commit…" data-tooltip={shortcut("commit") ? `Commit… (${shortcut("commit")})` : undefined} onclick={() => openForm()}>
        Commit… {#if shortcut("commit")}<span class="keys" aria-hidden="true">{shortcut("commit")}</span>{/if}
      </button>
    {/if}
  </div>
{:else}
<!-- svelte-ignore a11y_no_noninteractive_element_interactions (Escape is handled for the controls inside the group.) -->
<div class="commit" role="group" aria-label="Commit" onkeydown={onFormKey} style:--head-border={`color-mix(in srgb, ${lane(color)} var(--tint-head-border), transparent)`} style:--focus-ring="0 0 0 1px var(--head-border)" style:background={tint(color, "head")}>
  <div class="head">
    <div class="head-to">
      <span class="to"
          >Commit <button class={["target", { list: !!target || empty }]} bind:this={targetButton} onclick={openTargets} aria-haspopup="menu" aria-expanded={!!menu} aria-label="What to commit"
            >{empty ? "Without Changes" : (target?.name ?? "Staged")}<LucideIcon name="chevron-down" size={10} /></button
          > to <b data-tooltip={branch ?? "detached HEAD"} style:color={plate(color)}>{branch ?? "detached HEAD"}</b></span
        >
    </div>
    <div class="head-switches">
      <button class="amend" role="switch" aria-checked={draft.signOff} onclick={() => (draft.signOff = !draft.signOff)} data-tooltip="End the message with Signed-off-by and your name and email (git commit --signoff); stays on for this repository">
        Sign-off
        <span class={["switch", { on: draft.signOff }]}><span class="knob"></span></span>
      </button>
      <button class="amend" role="switch" aria-checked={draft.amend} onclick={toggleAmend} disabled={empty || !head || !!locked} data-tooltip={empty ? "Without Changes makes a new commit" : locked ? `${locked} is protected and its last commit is already pushed: make a new commit, or revert it from its menu` : "Replace the last commit instead of adding a new one"}>
        Amend
        <span class={["switch", { on: draft.amend }]}><span class="knob"></span></span>
      </button>
    </div>
    <span class="vsep" aria-hidden="true"></span>
    <button class="button mini text collapse" aria-expanded="true" onclick={collapseForm} data-tooltip="Collapse (Esc)" aria-label="Collapse">
      <span class="collapse-label">Collapse</span>
      <LucideIcon name="chevron-up" size={11} />
    </button>
  </div>
  <div class="body">
    <div class="fields">
      <div class="summary">
        <textarea
          aria-label="Commit summary"
          placeholder={`Summary (${shortcut("previousMessage") || "↑"} history)`}
          data-tooltip="{shortcut("previousMessage") || "↑"} and {shortcut("nextMessage") || "↓"} bring back your past messages"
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
        {#if SUMMARY_LIMIT}<span class={["counter", { over: summary.length > SUMMARY_LIMIT }]}>{summary.length}/{SUMMARY_LIMIT}</span>{/if}
      </div>
      <textarea
        aria-label="Commit description"
        placeholder="Description"
        rows="1"
        class="description"
        bind:this={descBox}
        bind:clientWidth={descWidth}
        bind:value={draft.description}
        oninput={() => { draft.templateChecked = true; }}
        onkeydown={onCommitKey}
      ></textarea>
    </div>
    <div class={["actions", { two: !!commitHint?.fix || !draft.amend }]}>
      {#if commitHint?.fix}
        <button class="button fix" onclick={commitHint.fix.run} disabled={blockCommit && commitHint.fix === stageOffer}>{commitHint.fix.label}</button>
      {:else if !draft.amend}
        <button class="button push" disabled={!canCommit || !!pushBlocked}
          data-tooltip={pushBlocked ?? "Commit locally, then review the push"} onclick={() => commit(true)}>Commit &amp; Push…</button>
      {/if}
      <button class="button primary go" onclick={() => commit()} disabled={!canCommit} data-tooltip={commitHint?.text ?? (!subject ? missingSummary : undefined)}>
        {draft.amend ? "Amend" : "Commit"} {#if shortcut("commitNow")}<span class="keys">{shortcut("commitNow")}</span>{/if}
      </button>
    </div>
  </div>
  <div class="footer">
    {#if hidden && !empty && !commitHint?.warn}
      <WhyNote text={hidden} warn grow />
      <button class="button mini" onclick={revealCommit}>Show All</button>
    {:else if commitHint}
      <WhyNote text={commitHint.text} warn={commitHint.warn} grow />
    {:else if !empty && onShowTarget && commitPaths.length > 0}
      <button type="button" class="status-note status-jump branch" onclick={onShowTarget} data-tooltip={statusTooltip}>
        <span class="status-lead" style:color={plate(color)}>
          <LucideIcon name={readyIcon} size={14} />
          <span class="status-count">{readyText}</span>
        </span>
        <span class="status-sep" aria-hidden="true">·</span>
        <span class="status-files">{filePreview}</span>
      </button>
    {:else}
      <span class={["status-note", { branch: !empty, "empty-status": empty }]} style:color={!empty ? plate(color) : undefined} data-tooltip={statusTooltip}>
        <LucideIcon name={readyIcon} size={14} />
        <span class="status-text">{readyText}</span>
      </span>
    {/if}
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
  .open-commit {
    flex-shrink: 1;
    min-width: 0;
    max-width: 70%;
    overflow: hidden;
  }
  .commit {
    min-height: 0;
    overflow-y: auto;
    margin-bottom: var(--space-2);
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px 10px;
    flex-wrap: nowrap;
    padding: 7px var(--space-3);
    border-bottom: 1px solid var(--sep);
    flex-shrink: 0;
  }
  .head-to {
    min-width: 0;
    flex: 1 1 0%;
  }
  .head-switches {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
  }
  .vsep {
    width: 1px;
    height: 14px;
    background: var(--sep);
    flex-shrink: 0;
  }
  .collapse {
    height: 22px;
    padding: 0 6px;
    gap: 4px;
    border-radius: var(--radius-s);
    font-size: var(--text-caption);
  }
  .body {
    padding: var(--space-2) var(--space-3);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    min-height: 0;
    min-width: 0;
  }
  .fields {
    display: grid;
    grid-template-rows: minmax(34px, auto) minmax(34px, auto);
    gap: var(--space-2);
    min-height: 0;
    min-width: 0;
    overflow-y: auto;
  }
  .actions {
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
    gap: var(--space-2);
    min-width: 0;
  }
  .actions .button {
    width: 100%;
    height: 34px;
    min-width: 0;
    overflow: hidden;
    padding-inline: 14px;
  }
  .actions .go {
    gap: var(--space-2);
  }
  .footer {
    display: flex;
    align-items: center;
    padding: 6px var(--space-3);
    min-height: 20px;
    border-top: 1px solid var(--sep);
    flex-shrink: 0;
  }
  .status-note {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1 1 auto;
    font-size: var(--text-small);
    line-height: 1.35;
    color: var(--text2);
  }
  .status-note.branch {
    font-weight: 500;
  }
  .status-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .status-note.empty-status .status-text {
    white-space: normal;
  }
  .status-jump {
    flex: 0 1 auto;
    max-width: 100%;
    margin-left: -6px;
    padding: 2px 6px;
    border-radius: var(--radius-s);
    text-align: left;
    transition: background-color 120ms ease;
  }
  .status-jump:hover {
    background: var(--row-hover);
  }
  .status-jump:active {
    background: var(--press-wash);
  }
  .status-lead {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
  }
  .status-sep {
    color: var(--text2);
    flex-shrink: 0;
  }
  .status-files {
    min-width: 0;
    color: var(--text2);
    font-weight: 400;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  @container commit-pane (width >= 760px) {
    .body {
      padding: 0;
      display: grid;
      grid-template-columns: minmax(0, 1fr) 212px;
      gap: 0;
      align-items: stretch;
    }
    .fields {
      padding: var(--space-2) 14px var(--space-2) var(--space-3);
    }
    .actions {
      padding: var(--space-2) var(--space-3) var(--space-2) 14px;
      border-left: 1px solid var(--sep);
      justify-content: flex-end;
      align-items: stretch;
    }
  }
  @container commit-pane (width >= 420px) and (width < 760px) {
    .actions.two {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      gap: var(--space-2);
    }
  }
  @container commit-pane (width < 520px) {
    .head {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      row-gap: 6px;
      column-gap: var(--space-2);
    }
    .head-to {
      grid-column: 1;
      grid-row: 1;
    }
    .collapse {
      grid-column: 2;
      grid-row: 1;
      justify-self: end;
    }
    .head-switches {
      grid-column: 1 / -1;
      grid-row: 2;
    }
    .vsep {
      display: none;
    }
  }
  @container commit-pane (width < 410px) {
    .collapse-label {
      display: none;
    }
    .collapse {
      width: 22px;
      padding: 0;
    }
  }
  .to {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    font-size: var(--text-caption);
    color: var(--text2);
    overflow: hidden;
    white-space: nowrap;
  }
  .to b {
    font-weight: 600;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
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
    flex-shrink: 0;
  }
  .target.list {
    color: var(--accent-ink);
    background: var(--accent-quiet);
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
    transition: border-color 0.12s, box-shadow 0.12s;
  }
  .summary:focus-within,
  .description:focus {
    border-color: var(--head-border);
    box-shadow: var(--focus-ring);
  }
  .summary textarea {
    flex-grow: 1;
    min-width: 0;
    min-height: 33px;
    max-height: min(160px, 100%);
    overflow-y: auto;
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
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
  }
  .counter.over {
    color: var(--orange);
    font-weight: 600;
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
    min-height: 34px;
    max-height: min(calc(10 * 1.45em + 15px), 100%);
    overflow-y: auto;
    transition: border-color 0.12s, box-shadow 0.12s;
  }
  textarea::placeholder {
    color: var(--text2);
    font-weight: 400;
  }
  .keys {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--text-caption);
    font-weight: 500;
    opacity: 0.85;
  }

  @container commit-pane (width < 760px) {
    .fields {
      margin: -1px;
      padding: 1px;
    }
  }
</style>
