<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import CheckboxMark from "./CheckboxMark.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import { useRepoScope } from "./repoScope";
  import { modal } from "./modal";
  import { type Part } from "./confirm.svelte";
  import { actionIconNames as icons } from "./icons";
  import { withKeys } from "./keys";
  import { isImeEscape } from "./shortcuts";
  import { plate, tint } from "./format";
  import MergePreview from "./MergePreview.svelte";
  import WhyNote from "./WhyNote.svelte";
  import PrefixField from "./PrefixField.svelte";
  import { splitPrefix, type BranchPrefix } from "./branchPrefixes";
  import { clampToastCenter } from "./notifications";
  import { prefs } from "./prefs.svelte";
  import CommandWords from "./CommandWords.svelte";
  import TipCard from "./TipCard.svelte";
  import { type TipId } from "./tips.svelte";
  import { bytes } from "./unusual";
  import { errorLine } from "./reads";
  import { commandsForCopy, needsStashContext, patchLines, stdinPaths, visiblePath } from "./term";
  import type { Action, NotKept } from "./types";

  const scope = useRepoScope();
  const { confirm, tips } = scope;

  let {
    repo,
    branch,
    color,
    toastTop = 60,
    toastBottom = 16,
    toastInsetLeft = 0,
    toastHeader = null,
    toastAnchor = null,
  }: {
    repo: string;
    branch: string | null;
    color: number;
    toastTop?: number;
    toastBottom?: number;
    toastInsetLeft?: number;
    toastHeader?: HTMLElement | null;
    toastAnchor?: HTMLElement | null;
  } = $props();

  let copied = $state(false);
  let goButton = $state<HTMLButtonElement>();
  let consoleButton = $state<HTMLButtonElement>();
  let fieldsBox = $state<HTMLDivElement>();
  let linesBox = $state<HTMLDivElement>();
  let toastEl = $state<HTMLDivElement>();
  let measuredTop = $state<number | null>(null);
  let measuredCenterX = $state<number | null>(null);

  const toastIcons = { done: "check", info: "info", warn: "triangle-alert", error: "circle-x" } as const;
  const toastPosition = $derived(prefs.get("oxbow.notifications.position"));

  function measureToastPlacement() {
    if (toastHeader) {
      const headerRect = toastHeader.getBoundingClientRect();
      measuredTop = headerRect.height > 0 ? Math.round(headerRect.bottom + 8) : null;
    } else {
      measuredTop = null;
    }
    if (toastPosition !== "topCenter" && toastPosition !== "bottomCenter") {
      measuredCenterX = null;
      return;
    }
    const target = toastAnchor?.firstElementChild as HTMLElement | null;
    const rect = target?.getBoundingClientRect();
    if (!rect || rect.width <= 0) {
      measuredCenterX = null;
      return;
    }
    const rawCenter = rect.left + rect.width / 2;
    const width = toastEl?.offsetWidth ?? 0;
    measuredCenterX = width > 0 ? clampToastCenter(rawCenter, width, window.innerWidth) : Math.round(rawCenter);
  }

  $effect.pre(() => {
    if (!confirm.toast) return;
    void toastPosition;
    void toastHeader;
    void toastAnchor;
    measureToastPlacement();
  });

  $effect(() => {
    if (!confirm.toast || toastPosition === "bottomRight") return;
    void confirm.toast.id;
    measureToastPlacement();
    const elements = new Set<Element>(
      [toastHeader, toastAnchor, toastAnchor?.firstElementChild, toastEl].filter((el): el is Element => !!el),
    );
    const observer = new ResizeObserver(() => measureToastPlacement());
    for (const el of elements) observer.observe(el);
    const onResize = () => measureToastPlacement();
    window.addEventListener("resize", onResize);
    const mainEl = toastHeader?.closest(".main") ?? null;
    mainEl?.addEventListener("transitionend", onResize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", onResize);
      mainEl?.removeEventListener("transitionend", onResize);
    };
  });

  const request = $derived(confirm.request);
  /** The prefix a new branch's name has, for the words under its box. */
  const prefixOf = (name: string, list: BranchPrefix[]) => list.find((p) => p.prefix === splitPrefix(name, list).prefix);
  const failed = $derived(confirm.phase === "failed");
  const running = $derived(confirm.phase === "running");
  /** A commit message: Return makes a new line, so the action runs with ⌘Return. */
  const multiline = $derived(!!request?.fields?.some((f) => f.text?.multiline));
  const recovery = $derived(failed ? confirm.recovery : null);
  const consoleTarget = $derived(failed ? confirm.failure?.console : undefined);
  const recoveryAction = $derived(recovery?.button ?? recovery?.act);
  // A bypass can be the alternative, the only recovery, or the final confirmation.
  const primaryException = $derived(failed ? recovery?.button?.exception : request?.exception);
  const exception = $derived(primaryException || recovery?.alt?.exception);
  // What the sheet says: the request, or after a failure the way out of it.
  const shown = $derived.by(() => {
    if (!request) return null;
    if (running) return { title: confirm.status + partsAt, body: [] as Part[], icon: request.icon, tone: request.danger ? "err" : "" };
    if (recovery) return { title: recovery.title, body: recovery.body, icon: recovery.icon, tone: recovery.tone };
    if (failed) return { title: "Git stopped with an error", body: [] as Part[], icon: request.icon, tone: "err" };
    return { title: request.title, body: request.body, icon: request.icon, tone: request.danger ? "err" : (request.tone ?? "") };
  });

  /** Which of the parts runs now, e.g. " 2 of 5", for an action that goes over several one at a time. */
  const partsAt = $derived.by(() => {
    const n = confirm.parts.length;
    if (n < 2) return "";
    // Parts that run side by side, like the files of a download, count what is done.
    if (confirm.parts.some((p) => p.bytes)) return ` ${confirm.parts.filter((p) => p.state === "done").length} of ${n} done`;
    const at = confirm.parts.findIndex((p) => p.state === "started");
    return at < 0 ? "" : ` ${at + 1} of ${n}`;
  });
  const PART_WORDS = { waiting: "Waiting", started: "Running…", done: "Done", failed: "Failed" };

  /** The lines of a rebase todo list, with the command word apart, at most `max` lines. */
  function todoLines(todo: string, max = 24): { kind: string; word: string; rest: string }[] {
    const all = todo.replace(/\n$/, "").split("\n").map((text) => {
      const space = text.indexOf(" ");
      const word = space < 0 ? text : text.slice(0, space);
      return { kind: word, word, rest: space < 0 ? "" : text.slice(space) };
    });
    if (all.length <= max) return all;
    return [...all.slice(0, max - 1), { kind: "more", word: "", rest: `… ${all.length - max + 1} more lines` }];
  }

  const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
  const isBisect = (action?: Action) => action?.kind === "bisectStart" || action?.kind === "bisectMark" || action?.kind === "bisectReset";
  const isSubmoduleStep = (action?: Action) => action?.kind === "submoduleUpdate" || action?.kind === "submoduleSync" || action?.kind === "submoduleAdd";

  /** The headline of one thing Undo can't bring back. */
  function gapTitle(gap: NotKept): string {
    switch (gap.kind) {
      case "conflictState":
        return "Undo can’t reopen this conflict";
      case "bigFiles":
        return `Undo can’t bring back ${gap.files.length + gap.more === 1 ? "this file" : "these files"}`;
      case "ignoredInTheWay":
        return `Files git ignores are written over for good`;
      case "unchecked":
        return `Files in ${gap.folders.length + gap.more === 1 ? gap.folders[0] : "these folders"} may be lost for good`;
      case "ignored":
        return `Files git ignores in ${gap.folder} are deleted for good`;
      case "worktree":
        if (gap.removed && gap.changed === null) return `Uncommitted files in ${gap.folder}, if any, are lost: git status failed there`;
        return gap.removed ? `${plural(gap.changed ?? 0, "uncommitted file")} in ${gap.folder} ${gap.changed === 1 ? "is" : "are"} lost` : `${gap.branch} is checked out in ${gap.folder}`;
      case "notLogged":
        if (isBisect(request?.action)) return "Undo can’t take back bisect steps";
        if (isSubmoduleStep(request?.action)) return "Undo can’t take back this submodule step";
        return "Undo can’t put the folder back";
      case "submoduleFolder":
        return `Undo can’t put ${gap.folder} back`;
      case "pushed":
        return `${gap.remote} already has ${gap.commits.length + gap.more === 1 ? "this commit" : `${plural(gap.commits.length + gap.more, "commit")}`}`;
    }
  }

  /** The line under the headline: why, and what to do instead. */
  function gapWhy(gap: NotKept): string {
    switch (gap.kind) {
      case "conflictState":
        return "Conflict stages, merge/rebase metadata and rerere records are not restored. The Operation Log keeps file snapshots: use Compare with Now → Browse Saved Files → Save As to recover a copy of a file. Abort abandons the operation; it does not rewind rerere.";
      case "bigFiles":
        return `Untracked files over ${Math.round(gap.limit / 1048576)} MB stay out of snapshots, so the Operation Log has no copy.`;
      case "ignoredInTheWay":
        return `The commit has files where these are. They are not in git or in the Operation Log, ${bytes(gap.bytes)} in all. Copy anything you need, like a .env file, first.`;
      case "unchecked":
        return `Oxbow couldn’t look through all of ${gap.folders.length + gap.more === 1 ? "it" : "them"}: too many files, or some it can’t read. Files over ${Math.round(gap.limit / 1048576)} MB and files git ignores there have no copy in the Operation Log. Copy anything you need first.`;
      case "ignored":
        return `They are not in git or in the Operation Log, ${bytes(gap.bytes)} in all. Copy anything you need, like a .env file, first.`;
      case "worktree":
        return gap.removed
          ? "Another folder’s changes are not in this repository’s Operation Log. Stash them first to keep them."
          : "Undo moves the branch, but the files in that folder stay as they are and show up there as changes.";
      case "notLogged":
        if (isBisect(request?.action)) return "Bisect steps are not in the Operation Log: git keeps the answers itself. Stopping or finishing the bisect goes back to where it started, with any changes put aside for it.";
        if (request?.action?.kind === "submoduleSync") return "Sync writes the URLs into .git/config, which the Operation Log doesn’t keep. Change .gitmodules and sync again to point it elsewhere.";
        if (request?.action?.kind === "submoduleAdd") return "The new folder is another repository, so adding it is not in the Operation Log. Remove takes the submodule out again.";
        if (isSubmoduleStep(request?.action)) return "A submodule’s folder is another repository, so this step is not in the Operation Log. Its commits stay: Update brings back the commit this repository records.";
        return `Worktree steps are not in the Operation Log. The branch and its commits stay, so you can make the folder again.`;
      case "submoduleFolder":
        return "Removing a submodule is not in the Operation Log. Its commits stay, so you can add it back, but files in its folder that aren’t in a commit are gone.";
      case "pushed":
        return `Undo changes only your copy of ${gap.branch}: ${gap.remote.split("/")[0]} keeps ${gap.commits.length + gap.more === 1 ? "it" : "them"}, and a later pull brings ${gap.commits.length + gap.more === 1 ? "it" : "them"} back. To take ${gap.commits.length + gap.more === 1 ? "it" : "them"} back for everyone, revert instead.`;
    }
  }

  /** A fix's steps in words, numbered above the commands. */
  const stepLines = $derived(request?.stepWords && confirm.steps.length && confirm.phase === "ask" ? request.stepWords(confirm.steps) : []);
  /** Where each step's commands start, for its title in the terminal, and the branch checked
   *  out when each command runs, for its prompt: a fix switches branches along the way. */
  const stepPlaces = $derived.by(() => {
    const starts = new Map<number, number>();
    const branches: (string | null)[] = [];
    let at = 0;
    let here = branch;
    confirm.steps.forEach((step, n) => {
      starts.set(at, n);
      for (let i = 0; i < step.commands; i++) branches[at + i] = here;
      at += step.commands;
      if (step.kind === "switch") here = step.branch;
      else if (step.kind === "createBranch" && step.switch) here = step.name || "…";
    });
    return { starts, branches };
  });

  /** The branch each command that ran was run on, by its line: a fix's steps switch branches. */
  const ranOn = $derived.by(() => {
    const out: (string | null)[] = [];
    if (request?.action?.kind !== "fix") return out;
    let n = 0;
    confirm.lines.forEach((line, i) => {
      if (line.kind === "cmd") out[i] = stepPlaces.branches[n++] ?? null;
    });
    return out;
  });

  /** Why the action button is grey, beside it, unless a field already says so under itself. */
  const blocked = $derived(request?.invalid && !request.fields?.some((f) => f.error === request.invalid) ? request.invalid : null);

  /** How to get it back, above the commands; "Undo brings it back" isn't true of what the gaps
   *  above it name. */
  const note = $derived.by(() => {
    const text = request?.note ?? "";
    const lost = confirm.notKept.some((g) => g.kind !== "pushed" && !(g.kind === "worktree" && !g.removed));
    return lost && /^Undo brings/.test(text) ? "Undo brings back everything else." : text;
  });

  /** A one-time tip about what the commands do, the first that hasn't been closed. */
  const tip = $derived.by((): TipId | undefined => {
    if (confirm.phase !== "ask") return undefined;
    const all = confirm.commands.map((c) => c.args);
    const found: TipId[] = [];
    if (all.some((a) => a[0] === "push" && a.some((x) => x.startsWith("--force-with-lease")))) found.push("forceLease");
    if (all.some((a) => a[0] === "commit" && a.includes("--amend"))) found.push("amend");
    if (all.some((a) => (a[0] === "revert" && !a.includes("--abort") && !a.includes("--continue")) || (a[0] === "reset" && a.some((x) => x === "--soft" || x === "--mixed" || x === "--hard") && a.length > 2 && a[a.length - 1] !== "HEAD")))
      found.push("revertReset");
    return found.find((id) => tips.shows(id));
  });

  const OUTPUT: Record<string, string> = {
    out: "var(--term-out)",
    err: "var(--term-err)",
    hint: "var(--term-hint)",
    ok: "var(--term-ok)",
  };

  const copyCommands = $derived(failed ? confirm.recoveryCommands : confirm.commands);
  const guarded = $derived(needsStashContext(copyCommands));
  async function copy() {
    if (guarded) return;
    const commands = copyCommands;
    await navigator.clipboard.writeText(commandsForCopy(commands)).catch(() => {});
    copied = true;
    setTimeout(() => (copied = false), 1500);
  }

  function onKey(event: KeyboardEvent) {
    if (!scope.isActive()) return;
    if (!request || isImeEscape(event)) return;
    const colorInput = event.target instanceof HTMLInputElement && event.target.type === "color" ? event.target : null;
    if (event.key === "Escape") {
      // WebKit can deliver Escape to the input while its native picker is closing.
      if (colorInput && CSS.supports("selector(input:open)") && colorInput.matches(":open")) return;
      event.preventDefault();
      if (running) confirm.stop();
      else confirm.cancel();
    } else if (
      event.key === "Enter" &&
      !event.isComposing &&
      confirm.phase === "ask" &&
      !(event.target instanceof HTMLButtonElement) &&
      !colorInput &&
      // Return makes a new line in a message; ⌘Return runs the action.
      !(!event.metaKey && !event.ctrlKey && (
        event.target instanceof HTMLTextAreaElement || (event.target instanceof HTMLElement && event.target.closest(".script-editor"))
      ))
    ) {
      event.preventDefault();
      if (request?.focusCancel) confirm.cancel();
      else confirm.go();
    }
  }

  // The action button takes the focus, so Return runs it and Escape cancels; a sheet that asks
  // for a name puts the cursor in its text box instead. Only when the sheet opens or changes
  // phase, not on every keystroke.
  let cancelButton = $state<HTMLButtonElement>();
  let focusedFor: unknown = null;

  /** Puts the cursor in a text box that appears with `focus`, e.g. a search box. */
  function focusIf(node: HTMLInputElement, on: boolean | undefined) {
    if (on) requestAnimationFrame(() => node.focus());
  }
  $effect(() => {
    // A closed sheet forgets, so the same sheet opened again gets the focus again.
    if (!request) focusedFor = null;
    const key = request && (confirm.phase === "ask" || recoveryAction || consoleTarget || recovery?.secrets?.length)
      ? `${confirm.phase}:${request.title}:${consoleTarget?.id ?? ""}:${recovery?.secrets?.length ? "secrets" : ""}`
      : null;
    if (!scope.isActive() || !key) { focusedFor = null; return; }
    if (key === focusedFor) return;
    // A background WebView may defer animation frames. Focus the safe button
    // as soon as it is mounted, before Return can reach the form underneath.
    if (exception || request?.focusCancel || recovery?.secrets?.length || recovery?.button?.checkOnly) {
      if (!cancelButton) return;
      focusedFor = key;
      cancelButton.focus({ preventScroll: true });
      return;
    }
    // A disabled primary button can't take focus. Wait for the plan if there's no text field.
    if (confirm.planning && !request?.fields?.some((field) => field.text)) return;
    focusedFor = key;
    requestAnimationFrame(() => {
      if (!scope.isActive() || key !== focusedFor) return;
      // The first text box, when a sheet has several.
      const textBox = fieldsBox?.querySelector<HTMLInputElement | HTMLTextAreaElement>(".text");
      if (confirm.phase === "ask" && textBox) {
        textBox.focus();
        textBox.select();
      } else (goButton ?? consoleButton)?.focus();
    });
  });

  // The live output follows the newest line, as a terminal does.
  $effect(() => {
    confirm.lines.length;
    confirm.recoveryCommands.length;
    // The box is a new element after the phase changes.
    const box = linesBox;
    if (box) requestAnimationFrame(() => (box.scrollTop = box.scrollHeight));
  });
  const titleId = $props.id();
</script>

<svelte:window onkeydown={onKey} />

{#snippet prompt(display: string, at: string | null = branch)}
  <div class="cmd">
    <!-- A step Oxbow does itself runs outside the repository, from the home folder. -->
    {#if request?.local}<span class="prompt">~ %</span>{:else}<span class="prompt">{`${repo} `}</span><span style:color={at === branch ? `var(--plate-${color})` : "var(--term-sub)"}>({at ?? "HEAD"})</span><span class="prompt">{" %"}</span>{/if}
    <CommandWords text={display} />
  </div>
{/snippet}

{#if request && shown}
  <!-- Run without asking: out of sight unless it takes a while, so a quick stage never flashes. -->
  <div class={["dim", { quiet: confirm.quiet && running }]}>
    <div class="sheet" {@attach fromAction(modal)} role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-busy={running}>
      <div class={["top", { editor: !!request.filterPreview }]}>
        <span
          class="tile"
          style:background={shown.tone === "err" ? "var(--danger-soft)" : shown.tone === "warn" ? "var(--orange-soft)" : tint(color, "label")}
          style:color={shown.tone === "err" ? "var(--red)" : shown.tone === "warn" ? "var(--orange)" : plate(color)}
        >
          <LucideIcon name={icons[shown.icon]} size={22} />
        </span>
        <div class="words">
          <span class="title" id={titleId}>{shown.title}</span>
          {#if shown.body.length}
            <span class="body">
              {#each shown.body as part, i (i)}
                {#if typeof part === "string"}{part}{:else if "branch" in part}<span class="chip" style:background={tint(part.color, "label")} style:color={plate(part.color)}>{part.branch}</span
                  >{:else if "code" in part}<span class={["chip mono", { "lock-path": !!confirm.failure?.indexLock }]}>{part.code}</span>{:else}<span class="quote">“{part.quote}”</span>{/if}
              {/each}
            </span>
          {/if}
        </div>
      </div>

      {#if recovery?.secrets?.length}
        <!-- Keyboard users need to scroll the entire report without moving to an action. -->
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="secrets" tabindex="0" role="region" aria-label="Possible secrets">
          {#each recovery.secrets as found, i (i)}
            <div class="secret">
              <div class="secret-head">
                <LucideIcon name="lock" size={13} color="var(--orange)" />
                <span class="mono where-line">{found.path}<span class="line-no">:{found.line}</span></span>
                <span class="kind">{found.kind}</span>
              </div>
              <div class="mono masked selectable">{found.masked}</div>
            </div>
          {/each}
        </div>
      {/if}

      {#if request.fields?.length && confirm.phase === "ask"}
        <div class={["fields", { editor: !!request.filterPreview }]} bind:this={fieldsBox}>
          {#each request.fields as field, i (i)}
            <div class="field">
              <span class="label">
                {#if field.icon}<LucideIcon name={field.icon} size={14} color="var(--accent)" />{/if}
                {field.label}
              </span>
              <div class="inputs">
                {#if field.color}
                  {const color = $derived(field.color)}
                  {const inputId = $derived(`${titleId}-color-${i}`)}
                  <div class="color-field">
                    <output for={inputId}>{color.value.toUpperCase()}</output>
                    <input
                      type="color"
                      id={inputId}
                      aria-label={field.label}
                      value={color.value}
                      oninput={(event) => confirm.change(color.edit(event.currentTarget.value))}
                    />
                  </div>
                {:else if field.text && field.text.codePath !== undefined}
                  {const text = $derived(field.text)}
                  {#snippet scriptFallback(loading: boolean)}
                    <textarea
                      class="text multiline script-fallback"
                      value={text.value}
                      placeholder={text.placeholder}
                      aria-label={field.label}
                      disabled={loading}
                      spellcheck="false"
                      autocorrect="off"
                      autocapitalize="off"
                      rows="4"
                      oninput={(e) => confirm.edit(text.edit(e.currentTarget.value))}
                    ></textarea>
                    <span class="field-note" role="status">{loading ? "Loading editor…" : "Syntax highlighting is unavailable. You can still edit the script."}</span>
                  {/snippet}
                  {#await import("./ScriptEditor.svelte")}
                    {@render scriptFallback(true)}
                  {:then { default: ScriptEditor }}
                    <ScriptEditor path={field.text.codePath} value={text.value} label={field.label} placeholder={text.placeholder} onedit={(value) => confirm.edit(text.edit(value))} />
                  {:catch}
                    {@render scriptFallback(false)}
                  {/await}
                {:else if field.text?.multiline}
                  {const text = $derived(field.text)}
                  <textarea
                    class="text multiline"
                    value={text.value}
                    placeholder={text.placeholder}
                    aria-label={field.label}
                    spellcheck="true"
                    rows="4"
                    oninput={(e) => confirm.edit(text.edit(e.currentTarget.value))}
                  ></textarea>
                {:else if field.text?.prefixes?.length || field.text?.branchRefs}
                  {const text = $derived(field.text)}
                  <PrefixField value={text.value} list={text.prefixes} branchRefs={text.branchRefs} placeholder={text.placeholder} label={field.label} focus={text.focus} onedit={(value) => confirm.edit(text.edit(value))} />
                {:else if field.text}
                  {const text = $derived(field.text)}
                  <input
                    class="text"
                    value={text.value}
                    placeholder={text.placeholder}
                    aria-label={field.label}
                    spellcheck="false"
                    autocomplete="off"
                    {@attach fromAction(focusIf, () => text.focus)}
                    oninput={(e) => confirm.edit(text.edit(e.currentTarget.value))}
                  />
                {/if}
                {#if field.chips?.length}
                  <span class="chips">
                    {#each field.chips as chip (chip.label)}
                      <button
                        class={["chip-button", { on: chip.on, mono: chip.mono }]}
                        aria-pressed={chip.on}
                        disabled={!!chip.off}
                        data-tooltip={chip.off}
                        onclick={() => !chip.on && confirm.change(chip.pick())}>{chip.label}</button
                      >
                    {/each}
                  </span>
                {/if}
                {#if field.error}<span class="field-note error">{field.error}</span>{:else if field.note}<span class="field-note">{field.note}</span
                  >{:else if field.text?.prefixes?.length && prefixOf(field.text.value, field.text.prefixes)}{const p = $derived(prefixOf(field.text.value, field.text.prefixes))}<span
                    class="field-note"><span class="mono">{p?.prefix}</span> · {p?.words}</span
                  >{/if}
              </div>
            </div>
          {/each}
        </div>
      {/if}

      {#if request.filterPreview && confirm.phase === "ask"}
        {const test = $derived(request.filterPreview)}
        <section class="test" aria-label="Filter preview">
          <div class="test-side">
            <div class="sample-head">
              <label for={titleId+'-sample'}><LucideIcon name="text-cursor-input" size={14} color="var(--accent)"/>Sample</label>
              {#if test.auto}<small>Auto</small>{:else}
                <button type="button" class="restore" onclick={()=>confirm.edit(test.edit())}>Use Auto Sample</button>
              {/if}
            </div>
            <input id={titleId+'-sample'} class="text mono" value={test.initial?'':test.sample} maxlength="4096"
              placeholder={test.initial?test.sample:'Enter text to test'} spellcheck="false"
              oninput={(event)=>confirm.edit(test.edit(event.currentTarget.value))}/>
          </div>
          <div class="direction"><LucideIcon name="arrow-right" size={16} color="var(--green)"/></div>
          <div class="test-side">
            <label for={titleId+'-result'}><LucideIcon name="diff" size={14} color="var(--accent)"/>Result {#if test.status}<small>{test.status}</small>{/if}</label>
            <output class={["mono", { initial: test.initial }]} id={titleId+'-result'} for={titleId+'-sample'}>{test.result}</output>
          </div>
        </section>
      {/if}

      {#if request.preview && confirm.phase === "ask"}
        <MergePreview preview={request.preview} />
      {/if}

      {#if request.warning && confirm.phase === "ask"}
        <div class="gaps" role="note">
          <div class="gap">
            <div class="gap-head">
              <LucideIcon name="triangle-alert" size={14} />
              <span class="gap-title">{request.warning.title}</span>
            </div>
            <p class="gap-why">
              {#each request.warning.body as part, i (i)}
                {#if typeof part === "string"}{part}{:else if "branch" in part}<span class="chip" style:background={tint(part.color, "label")} style:color={plate(part.color)}>{part.branch}</span
                  >{:else if "code" in part}<span class="chip mono">{part.code}</span>{:else}<span class="quote">“{part.quote}”</span>{/if}
              {/each}
            </p>
          </div>
        </div>
      {/if}

      {#if request.list?.length && confirm.phase === "ask"}
        <div class="parts" aria-label={request.list.length === 1 ? "The one" : "Each one"}>
          {#each request.list as item, i (i)}
            {#if item.group && item.group !== request.list[i - 1]?.group}
              <div class="part-group">{item.group}</div>
            {/if}
            <div class="part">
              <span class="part-words"><span class={["part-name", { mono: !item.words }]} data-tooltip={item.name}>{item.name}</span></span>
              <span class={["part-state", { code: item.code, wrap: item.wrap }]}>{item.meta}</span>
            </div>
          {/each}
        </div>
      {/if}

      {#if confirm.parts.length > 1 && confirm.phase !== "ask"}
        <div class="parts" aria-label="Each one">
          {#each confirm.parts as part (part.name)}
            <div class="part {part.state}">
              <span class="part-mark">
                {#if part.state === "done"}
                  <LucideIcon name="check" size={14} />
                {:else if part.state === "failed"}
                  <LucideIcon name="triangle-alert" size={14} />
                {:else}
                  <span class="dot"></span>
                {/if}
              </span>
              <span class="part-words">
                <span class="mono part-name">{part.name}</span>
                {#if part.state === "failed"}
                  <span class="part-why" data-tooltip={part.error ?? ""}>{#if part.inner}In <span class="mono">{part.inner.slice(part.name.length + 1)}</span>, its own submodule: {/if}{(request.partWhy ?? errorLine)(part.error ?? "")}</span>
                {/if}
              </span>
              {#if part.state === "started" && part.bytes}
                <span class="part-state part-bytes" data-tooltip="{bytes(part.bytes.done)} of {bytes(part.bytes.total)}">
                  <span class="part-bar"><span style:width="{part.bytes.total ? Math.min(100, (100 * part.bytes.done) / part.bytes.total) : 0}%"></span></span>
                  {bytes(part.bytes.done)} of {bytes(part.bytes.total)}
                </span>
              {:else}
                <span class="part-state">{PART_WORDS[part.state]}</span>
              {/if}
            </div>
          {/each}
        </div>
      {/if}

      {#if request.options?.length && confirm.phase === "ask"}
        <div class="options">
          {#each request.options as option (option.label)}
            <button class="option" data-tooltip={option.tooltip} role="checkbox" aria-checked={option.on} onclick={() => confirm.change(option.toggle())}>
              <CheckboxMark on={option.on} />
              <span class="option-words"><span>{option.label}</span>{#if option.sub}<span class="sub">{option.sub}</span>{/if}</span>
            </button>
          {/each}
        </div>
      {/if}

      {#if stepLines.length}
        <ol class="steps" aria-label="Steps">
          {#each stepLines as line, n (n)}
            <li class="step">
              <span class="num">{n + 1}</span>
              <span class="step-words">
                <span>
                  {#each line.parts as part, i (i)}
                    {#if typeof part === "string"}{part}{:else if "branch" in part}<span class="chip" style:background={tint(part.color, "label")} style:color={plate(part.color)}>{part.branch}</span
                      >{:else if "code" in part}<span class="chip mono">{part.code}</span>{:else}<span class="quote">“{part.quote}”</span>{/if}
                  {/each}
                </span>
                {#if line.sub}<span class="step-sub">{line.sub}</span>{/if}
              </span>
            </li>
          {/each}
        </ol>
      {/if}

      {#if confirm.notKept.length && confirm.phase === "ask"}
        <div class="gaps" aria-label="What Undo can’t bring back">
          {#each confirm.notKept as gap, i (i)}
            <div class="gap">
              <div class="gap-head">
                <LucideIcon name="triangle-alert" size={14} />
                <span class="gap-title">{gapTitle(gap)}</span>
              </div>
              <p class="gap-why">{gapWhy(gap)}</p>
              {#if gap.kind === "bigFiles" || gap.kind === "ignored" || gap.kind === "ignoredInTheWay"}
                <div class="gap-files">
                  {#each gap.files as file (file.path)}
                    <div class="gap-file"><span class="mono gap-path">{file.path}</span><span class="gap-size">{bytes(file.size)}</span></div>
                  {/each}
                  {#if gap.more}<div class="gap-file more">and {plural(gap.more, "more")}</div>{/if}
                </div>
              {:else if gap.kind === "unchecked" && gap.folders.length + gap.more > 1}
                <div class="gap-files">
                  {#each gap.folders as folder (folder)}
                    <div class="gap-file"><span class="mono gap-path">{folder}</span></div>
                  {/each}
                  {#if gap.more}<div class="gap-file more">and {plural(gap.more, "more")}</div>{/if}
                </div>
              {:else if gap.kind === "pushed"}
                <div class="gap-files">
                  {#each gap.commits as commit (commit.id)}
                    <div class="gap-file"><span class="mono gap-sha">{commit.id.slice(0, 7)}</span><span class="gap-path">{commit.summary}</span></div>
                  {/each}
                  {#if gap.more}<div class="gap-file more">and {plural(gap.more, "more")}</div>{/if}
                </div>
              {/if}
            </div>
          {/each}
        </div>
      {/if}

      {#if note && confirm.phase === "ask"}
        <div class={["back", { tip: !!request.filterPreview }]}>
          {#if /\bUndo\b|\bback\b/.test(note)}
            <LucideIcon name={icons.undo} size={14} />
          {:else}
            <LucideIcon name="info" size={14} />
          {/if}
          <span>{note}</span>
        </div>
      {/if}

      {#if tip}<TipCard id={tip} />{/if}

      <!-- With "Show the git command" off, the commands stay out of the question; git's output
           still shows once it runs. -->
      {#if confirm.failure?.kind !== "commitIdentity" && (confirm.phase !== "ask" || (confirm.commands.length > 0 && prefs.get("oxbow.confirm.showCommand"))) && !(request.local && !request.local.commands.length)}
      <div class="term" aria-label="Git command">
        <div class="bar">
          <span class="light"></span><span class="light"></span><span class="light"></span>
          <span class="where">{request.local || !repo ? "zsh" : `zsh · ${repo}`}</span>
          <button class="copy" onclick={copy} disabled={!copyCommands.length || guarded} data-tooltip={guarded ? "This command requires Oxbow’s checks or patch input." : undefined}>
            <LucideIcon name="copy" size={11} />
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <div class="lines mono selectable" bind:this={linesBox} aria-live="polite">
          {#if confirm.phase === "ask"}
            {#each confirm.commands as command, i (i)}
              {const paths = $derived(stdinPaths(command))}
              {#if stepPlaces.starts.has(i) && stepLines.length}
                {const n = $derived(stepPlaces.starts.get(i)!)}
                <div class="comment step-head">{`# ${n + 1} · ${stepLines[n]?.head ?? ""}`}</div>
              {/if}
              {#if command.before}{@render prompt(command.before)}{/if}
              {#if command.input && !paths}
                <div class="comment"># Oxbow writes a patch with just these lines and feeds it on stdin:</div>
                {#each patchLines(command.input, command.patchLineCount) as line, k (k)}<div class="patch {line.kind}">{line.text}</div>{/each}
              {/if}
              {@render prompt(command.display, stepPlaces.branches[i] ?? branch)}
              {#if paths}
                <div class="comment"># {paths.length.toLocaleString("en-US")} {paths.length === 1 ? "path" : "paths"} on stdin</div>
                {#each paths.slice(0, 4) as path, k (k)}<div class="stdin-path">{visiblePath(path)}</div>{/each}
                {#if paths.length > 4}<div class="comment"># … {(paths.length - 4).toLocaleString("en-US")} more {paths.length === 5 ? "path" : "paths"}</div>{/if}
              {:else if command.comment}<div class="comment"># {command.comment}</div>{/if}
              {#if command.todo}
                <div class="comment"># Oxbow hands git this todo list instead of opening an editor:</div>
                {#each todoLines(command.todo) as line, k (k)}<div class="todo {line.kind}"><span class="todo-word">{line.word}</span>{line.rest}</div>{/each}
              {/if}
            {/each}
          {:else}
            {#each confirm.lines as line, i (i)}
              {#if line.kind === "cmd"}{@render prompt(line.text, ranOn[i] ?? branch)}{:else}<div class="output" style:color={OUTPUT[line.kind]}>{line.text}</div>{/if}
            {/each}
            {#if recovery?.checked?.length}
              {#if !recovery.secrets}<div class="comment"># Oxbow checked why:</div>{/if}
              {#each recovery.checked as line, i (i)}
                {#if line.kind === "cmd"}{@render prompt(line.text)}{:else if line.kind === "hint"}<div class="comment">{line.text}</div>{:else}<div class="output" style:color={OUTPUT[line.kind]}>{line.text}</div>{/if}
              {/each}
            {/if}
            {#if recovery?.button && confirm.recoveryCommands.length}
              <div class="comment gap"># {recovery.button.label} runs {confirm.recoveryCommands.length === 1 ? "this" : "these"}:</div>
              {#each confirm.recoveryCommands as command, i (i)}{@render prompt(command.display)}{/each}
            {/if}
          {/if}
        </div>
      </div>
      {/if}

      {#if running}
        <div class="run">
          <span class="track"><span class={["fill", { busy: confirm.progress === null }]} style:width="{confirm.progress ?? 30}%"></span></span>
          <button class="button" onclick={() => confirm.stop()} data-tooltip={withKeys("Stop", "Escape")}>Stop</button>
        </div>
      {:else}
        {#snippet actionButton()}
          {#if !failed}
            <button class={["button primary", { danger: request.danger, exception: primaryException }]} bind:this={goButton} disabled={!confirm.canGo} data-tooltip={request.invalid ?? (request.focusCancel ? request.button : withKeys(request.button, multiline ? "Mod+Enter" : "Enter"))} onclick={() => confirm.go()}>{request.button}</button>
          {:else if recovery?.button}
            <button class={["button primary", { danger: recovery.button.danger, exception: primaryException }]} bind:this={goButton} disabled={confirm.recovering || !!recovery.button.blocked} data-tooltip={recovery.button.blocked} onclick={() => confirm.recover()}>{recovery.button.label}</button>
          {:else if recovery?.act}
            <button class="button primary" bind:this={goButton} disabled={confirm.recovering} onclick={() => confirm.act()}>{recovery.act.label}</button>
          {/if}
        {/snippet}
        <div class={["foot", { "exception-actions": !!recovery?.secrets?.length || exception }]}>
          {#if primaryException}{@render actionButton()}{/if}
          {#if !failed && request.back}
            {const back = $derived(request.back)}
            <button
              class="alt back-button"
              onclick={() => {
                confirm.cancel();
                back.run();
              }}><LucideIcon name="chevron-left" size={14} />{back.label}</button
            >
          {/if}
          {#if recovery?.alt}
            <button class={[recovery.alt.exception ? "button primary exception" : "alt", { danger: recovery.alt.danger }]} disabled={confirm.recovering} onclick={() => confirm.alternative()}>{confirm.alternativeLabel}</button>
          {:else if !failed && request.alt}
            {const alt = $derived(request.alt)}
            <button class="alt" onclick={() => confirm.change(alt.request())}>{alt.label}</button>
          {/if}
          {#if !failed && blocked && !request.filterPreview}
            <WhyNote text={blocked} grow />
          {:else}
            <span class="note">{failed ? (recovery?.note ?? "Nothing else was run.") : ""}</span>
          {/if}
          {#if failed}
            <button class="button" bind:this={cancelButton} onclick={() => confirm.cancel()} data-tooltip={withKeys(recovery?.close ?? "Close", "Escape")}>{recovery?.close ?? "Close"}</button>
            {#if consoleTarget}
              <button class={["button", { primary: !recoveryAction }]} bind:this={consoleButton} onclick={() => confirm.openConsole()}>Open in Console</button>
            {/if}
          {:else}
            <button class="button" bind:this={cancelButton} onclick={() => confirm.cancel()} data-tooltip={withKeys("Cancel", "Escape")}>Cancel</button>
          {/if}
          {#if !primaryException}{@render actionButton()}{/if}
        </div>
      {/if}
    </div>
  </div>
{/if}

{#if confirm.toast}
  {const toast = $derived(confirm.toast)}
  {#key toast.id}
    <div
      bind:this={toastEl}
      class="toast {toast.tone} pos-{toastPosition}"
      style:--toast-bottom="{toastBottom}px"
      style:--toast-top="{measuredTop ?? toastTop}px"
      style:--toast-inset-left="{toastInsetLeft}px"
      style:--toast-center-x={measuredCenterX === null ? undefined : `${measuredCenterX}px`}
      role={toast.tone === "error" ? "alert" : "status"}
      onpointerenter={() => confirm.hold()}
      onpointerleave={() => confirm.release()}
    >
      <span class="mark" aria-hidden="true">
        <LucideIcon name={toastIcons[toast.tone]} size={16} />
      </span>
      <span class="words">{toast.text}</span>
      {#if toast.action}
        <button class="undo" onclick={() => { const action = toast.action; confirm.dismiss(); action?.run(); }}>{toast.action.label}</button>
      {/if}
      {#if confirm.toastUndo}<button class="undo" onclick={() => confirm.undo()}>Undo</button>{/if}
      <button class="close" data-tooltip="Close" aria-label="Close" onclick={() => confirm.dismiss()}>
        <LucideIcon name="x" size={11} />
      </button>
      {#if confirm.toastTime}<span class="time" style:animation-duration="{confirm.toastTime}ms"></span>{/if}
    </div>
  {/key}
{/if}

<style>
  .top.editor { align-items: center; }
  .editor .label { display: flex; align-items: center; gap: 4px; width: 106px; }
  .back.tip {
    padding: 10px 12px;
    border-radius: var(--radius-l);
    background: color-mix(in srgb, var(--accent) 7%, var(--win));
    border: 0.5px solid color-mix(in srgb, var(--accent) 22%, transparent);
  }
  .back.tip > :global(svg) { color: var(--accent); flex-shrink: 0; }
  .editor input::placeholder { color: var(--text2); }
  @media (max-width: 500px) {
    .fields.editor { padding-left: 0; }
  }
  .test {
    display:grid;grid-template-columns:minmax(0,1fr) 16px minmax(0,1fr);
    gap:6px 10px;padding:12px;align-items:center;background:var(--field);border-radius:var(--radius-l);
    border:0.5px solid var(--sep);color:var(--text2);font-size:var(--text-small);
  }
  .sample-head {display:flex;align-items:center;justify-content:space-between}
  .restore {font:inherit;color:var(--accent);padding:0;background:transparent;border:0}
  .restore:hover {text-decoration:underline}
  .test-side {display:contents}
  .test-side:last-child > label {grid-area:1/3}
  .test input.text {grid-area:2/1}
  .test output {grid-area:2/3}
  .test input.text, .test output {font-family:var(--mono);line-height:16px;min-width:0}
  .test label,.sample-head {line-height:16px;align-items:center}
  .test label, .editor .label {font-size:var(--text-body);font-weight:600;color:var(--text)}
  .test label {display:flex;gap:4px;flex-wrap:wrap}
  .test label small {margin-left:auto}
  .test small {font-size:var(--text-caption);font-weight:400;color:var(--text2)}
  .test input.text {width:100%;min-width:0;font-size:var(--text-small)}
  .test input::placeholder, .test output.initial {color:var(--text2)}
  .direction {grid-area:2/2;display:grid;place-items:center;justify-self:center}
  .test output {color:var(--text);padding:6px 0;white-space:pre-wrap;overflow-wrap:anywhere;max-height:88px;overflow:auto;user-select:text;-webkit-user-select:text}
  @media(max-width:580px){
    .test {grid-template-columns:minmax(0,1fr);gap:4px}
    .test-side:last-child > label,.test input.text,.test output,.direction {grid-area:auto}
    .direction {transform:rotate(90deg)}
  }


  .dim {
    position: fixed;
    inset: 0;
    z-index: 40;
    background: var(--dim);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .dim.quiet {
    opacity: 0;
    animation: appear 0.15s 0.6s forwards;
  }
  @keyframes appear {
    to {
      opacity: 1;
    }
  }
  .sheet {
    width: min(620px, calc(100vw - 48px));
    max-height: calc(100vh - 48px);
    overflow-y: auto;
    padding: 22px 22px 18px;
    border-radius: var(--radius-sheet);
    background: var(--sheet);
    border: 0.5px solid var(--glass-border);
    box-shadow: var(--shadow-sheet);
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .top {
    display: flex;
    gap: 14px;
    align-items: flex-start;
  }
  .tile {
    width: 44px;
    height: 44px;
    flex-shrink: 0;
    border-radius: var(--radius-l);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .words {
    flex-grow: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .title {
    overflow-wrap: anywhere;
    font-size: var(--text-heading);
    font-weight: 700;
    line-height: 1.3;
  }
  .body {
    line-height: 1.75;
    overflow-wrap: anywhere;
  }
  .chip {
    padding: 1px 6px;
    border-radius: var(--radius-s);
    background: var(--field);
    font-weight: 500;
    white-space: pre-wrap;
  }
  .chip.mono {
    padding: 1px 5px;
    font-weight: 400;
    font-size: var(--text-small);
  }
  .chip.lock-path {
    padding: 0;
    background: transparent;
  }
  .quote {
    font-weight: 600;
  }
  .term {
    border-radius: var(--radius-l);
    overflow: hidden;
    background: var(--term);
    border: 0.5px solid var(--term-border);
    box-shadow: var(--term-shadow);
  }
  .bar {
    height: 28px;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 8px 0 11px;
    background: var(--term-bar);
    border-bottom: 0.5px solid var(--term-border);
  }
  .light {
    width: 9px;
    height: 9px;
    border-radius: var(--radius-pill);
    background: var(--term-dot);
  }
  .where {
    flex-grow: 1;
    text-align: center;
    font-size: var(--text-caption);
    color: var(--term-dim);
  }
  .copy {
    display: flex;
    align-items: center;
    gap: 4px;
    height: 20px;
    padding: 0 8px;
    border-radius: var(--radius-s);
    font-size: var(--text-caption);
    color: var(--term-dim);
    background: var(--term-button);
  }
  .lines {
    padding: 10px 14px 12px;
    font-family: var(--term-font);
    font-size: var(--term-size);
    line-height: var(--term-line);
    max-height: 240px;
    overflow-y: auto;
  }
  .cmd {
    white-space: pre-wrap;
    padding-left: 24px;
    text-indent: -24px;
    overflow-wrap: anywhere;
  }
  .prompt {
    color: var(--term-dim);
  }
  .patch {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--term-dim);
  }
  .stdin-path {
    padding-left: 16px;
    color: var(--term-text);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .patch.at {
    color: var(--term-hint);
  }
  .patch.add {
    color: var(--term-ok);
  }
  .patch.del {
    color: var(--term-err);
  }
  .comment {
    color: var(--term-comment);
    font-style: italic;
  }
  /* A rebase todo list, the way git's editor shows it: the command word colored by what it does. */
  .todo {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--term-text);
    padding-left: 16px;
  }
  .todo-word {
    color: var(--term-sub);
  }
  .todo.drop .todo-word {
    color: var(--term-err);
  }
  .todo.fixup .todo-word,
  .todo.squash .todo-word {
    color: var(--term-flag);
  }
  .todo.update-ref .todo-word,
  .todo.exec .todo-word {
    color: var(--term-sha);
  }
  .todo.more {
    color: var(--term-dim);
  }
  .output {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    padding-left: 16px;
  }
  .gap {
    padding-top: 6px;
  }
  .fields {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding-left: 58px;
  }
  .field {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }
  .label {
    width: 70px;
    flex-shrink: 0;
    font-size: var(--text-small);
    line-height: 28px;
    color: var(--text2);
  }
  .inputs {
    flex-grow: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .color-field {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--space-2);
  }
  .color-field output {
    color: var(--text2);
    font-size: var(--text-small);
    font-variant-numeric: tabular-nums;
  }
  .color-field input {
    width: 34px;
    height: 28px;
    padding: 2px 4px;
    border: 1px solid var(--sep);
    border-radius: var(--radius-s);
    background: var(--field);
    cursor: pointer;
  }
  .text {
    height: 28px;
    padding: 0 10px;
    border-radius: var(--radius-m);
    background: var(--win);
    border: 1px solid var(--sep);
    color: var(--text);
    font: inherit;
    font-size: var(--text-body);
    outline: none;
    user-select: text;
    -webkit-user-select: text;
  }
  .text.multiline {
    height: auto;
    min-height: 84px;
    padding: 6px 10px;
    line-height: 1.4;
    resize: vertical;
  }
  .text.script-fallback {
    height: calc(4 * var(--code-line) + 14px);
    font: var(--code-size)/var(--code-line) var(--code-font);
    background: var(--code-bg, var(--win));
  }
  .text.script-fallback:disabled {
    background: var(--field);
    color: var(--text2);
    opacity: 1;
  }
  .text:focus {
    border-color: var(--accent);
    box-shadow: var(--focus-ring);
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 2px;
    padding: 2px;
    border-radius: var(--radius-m);
    background: var(--field);
    align-self: flex-start;
  }
  .chip-button {
    height: 24px;
    padding: 0 11px;
    border-radius: var(--radius-s);
    font-size: var(--text-small);
  }
  .chip-button.on {
    background: var(--side-sel);
    font-weight: 600;
  }
  .chip-button.mono {
    font-family: var(--mono);
  }
  .chip-button:disabled {
    opacity: 0.4;
  }
  .field-note {
    font-size: var(--text-small);
    line-height: 1.4;
    color: var(--text2);
  }
  .field-note.error {
    color: var(--red);
  }
  .parts {
    margin-left: 58px;
    border: 1px solid var(--sep);
    border-radius: var(--radius-l);
    max-height: 180px;
    overflow-y: auto;
  }
  .part {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    padding: 6px 12px;
    font-size: var(--text-small);
  }
  .part + .part,
  .part + .part-group {
    border-top: 0.5px solid var(--sep);
  }
  .part-state.wrap {
    max-width: 75%;
    overflow-wrap: anywhere;
    text-align: right;
  }
  .part-state.code {
    font-family: var(--mono);
    color: var(--text);
    white-space: normal;
    overflow-wrap: anywhere;
    user-select: text;
  }
  /* "3 commits", then "4 files": a heading over each group of the list. */
  .part-group {
    padding: 6px 12px 3px;
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .part-mark {
    width: 14px;
    height: 16px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text2);
  }
  .part.done .part-mark {
    color: var(--accent-text);
  }
  .part.failed .part-mark,
  .part.failed .part-state {
    color: var(--orange);
  }
  .part-mark .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    border: 1.5px solid currentColor;
  }
  .part.started .dot {
    border-color: var(--accent);
    background: var(--accent);
    animation: pulse 1s ease-in-out infinite alternate;
  }
  @keyframes pulse {
    to {
      opacity: 0.35;
    }
  }
  .part-words {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .part-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .part-why {
    color: var(--text2);
    line-height: 1.4;
  }
  .part-state {
    flex-shrink: 0;
    color: var(--text2);
  }
  .part.waiting .part-name {
    color: var(--text2);
  }
  .part-bytes {
    display: flex;
    align-items: center;
    gap: 8px;
    font-variant-numeric: tabular-nums;
  }
  .part-bar {
    width: 64px;
    height: 4px;
    border-radius: 2px;
    background: var(--sep);
    overflow: hidden;
  }
  .part-bar span {
    display: block;
    height: 100%;
    background: var(--accent);
  }
  .gaps {
    margin-left: 58px;
    padding: 4px 12px;
    border-radius: var(--radius-l);
    background: var(--orange-soft);
    display: flex;
    flex-direction: column;
  }
  .gap {
    padding: 8px 0;
  }
  .gap + .gap {
    border-top: 0.5px solid color-mix(in srgb, var(--orange) 25%, transparent);
  }
  .gap-head {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--orange);
  }
  .gap-title {
    font-weight: 600;
    font-size: var(--text-body);
  }
  .gap-why {
    margin: 3px 0 0 20px;
    font-size: var(--text-small);
    line-height: 1.45;
    color: var(--text2);
  }
  .gap-files {
    margin: 6px 0 0 20px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .gap-file {
    display: flex;
    gap: 10px;
    font-size: var(--text-small);
    min-width: 0;
  }
  .gap-file.more {
    color: var(--text2);
  }
  .gap-path {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .gap-size,
  .gap-sha {
    flex-shrink: 0;
    color: var(--text2);
  }
  .secrets {
    display: flex;
    flex-direction: column;
    margin-left: 58px;
    border-radius: var(--radius-l);
    background: var(--field);
    overflow-y: auto;
    max-height: clamp(128px, 38dvh, 350px);
    min-height: 84px;
  }
  .exception-actions {
    flex-wrap: wrap;
    justify-content: flex-end;
  }
  .exception-actions .note:empty {
    display: none;
  }
  .exception-actions .note {
    flex-basis: 100%;
    order: -1;
  }
  .exception-actions .exception,
  .exception-actions .alt {
    margin-right: auto;
  }
  @media (max-width: 560px) {
    .sheet:has(.secrets) {
      padding: 16px;
    }
    .sheet:has(.secrets) .term,
    .sheet .secrets {
      margin-left: 0;
    }
  }
  .secret {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 8px 12px;
  }
  .secret + .secret {
    border-top: 0.5px solid var(--sep);
  }
  .secret-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .where-line {
    font-size: var(--text-small);
    min-width: 100px;
    flex: 1;
    overflow-wrap: anywhere;
  }
  .line-no {
    color: var(--text2);
  }
  .kind {
    margin-left: auto;
    flex-shrink: 0;
    padding: 1px 8px;
    border-radius: var(--radius-m);
    background: var(--orange-soft);
    color: var(--orange);
    font-size: var(--text-caption);
    font-weight: 500;
  }
  .masked {
    font-size: var(--text-small);
    color: var(--text2);
    padding-left: 19px;
    white-space: pre;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .options {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-left: 58px;
  }
  .option {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    white-space: normal;
    text-align: left;
  }
  .option :global(.checkbox-mark) { margin-top: 2px; }
  .option-words {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .sub {
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .run {
    display: flex;
    align-items: center;
    gap: 14px;
    padding-top: 2px;
  }
  .track {
    flex-grow: 1;
    height: 4px;
    border-radius: var(--radius-pill);
    background: var(--field);
    overflow: hidden;
  }
  .fill {
    display: block;
    height: 4px;
    border-radius: var(--radius-pill);
    background: var(--accent);
    transition: width 0.25s;
  }
  /* Before git reports a percent, the bar slides back and forth. */
  .fill.busy {
    animation: slide 1.2s ease-in-out infinite alternate;
  }
  @keyframes slide {
    from {
      transform: translateX(-60%);
    }
    to {
      transform: translateX(300%);
    }
  }
  .alt {
    flex-shrink: 0;
    height: 30px;
    padding: 0 12px;
    margin-left: -12px;
    border-radius: var(--radius-m);
    font-weight: 500;
  }
  .alt.danger {
    color: var(--red);
  }
  /* Toasts follow the position and style chosen in Settings › Appearance › Notifications. */
  .toast {
    position: fixed;
    z-index: 42;
    display: flex;
    align-items: flex-start;
    gap: 10px;
    width: max-content;
    min-width: 280px;
    max-width: min(480px, calc(100vw - 32px));
    padding: 10px 10px 11px 14px;
    border-radius: var(--radius-l);
    overflow: hidden;
    color: var(--toast-text);
    background: var(--toast-bg);
    border: 1px solid color-mix(in srgb, var(--tone) var(--toast-border-tone), var(--toast-border));
    box-shadow: inset var(--toast-stripe) 0 0 var(--tone), var(--toast-shadow);
    animation-duration: 0.22s;
    animation-timing-function: cubic-bezier(0.2, 0.9, 0.3, 1.1);
    --tone: var(--toast-info);
    --tone-soft: var(--toast-info-soft);
  }
  .toast.pos-bottomCenter {
    bottom: var(--toast-bottom);
    left: var(--toast-center-x, calc(50% + var(--toast-inset-left, 0px) / 2));
    transform: translateX(-50%);
    animation-name: toast-in-bottom-center;
  }
  .toast.pos-bottomRight {
    bottom: var(--toast-bottom);
    right: 16px;
    animation-name: toast-in-bottom;
  }
  .toast.pos-topRight {
    top: var(--toast-top, 60px);
    right: 16px;
    animation-name: toast-in-top;
  }
  .toast.pos-topCenter {
    top: var(--toast-top, 60px);
    left: var(--toast-center-x, calc(50% + var(--toast-inset-left, 0px) / 2));
    transform: translateX(-50%);
    max-width: min(480px, calc(100vw - 32px));
    animation-name: toast-in-top-center;
  }
  .toast.done {
    --tone: var(--toast-done);
    --tone-soft: var(--toast-done-soft);
  }
  .toast.info {
    --tone: var(--toast-info);
    --tone-soft: var(--toast-info-soft);
  }
  .toast.warn {
    --tone: var(--toast-warn);
    --tone-soft: var(--toast-warn-soft);
  }
  .toast.error {
    --tone: var(--toast-error);
    --tone-soft: var(--toast-error-soft);
  }
  @keyframes toast-in-bottom-center {
    from {
      opacity: 0;
      transform: translate(-50%, 12px);
    }
    to {
      opacity: 1;
      transform: translate(-50%, 0);
    }
  }
  @keyframes toast-in-bottom {
    from {
      opacity: 0;
      transform: translateY(12px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }
  @keyframes toast-in-top {
    from {
      opacity: 0;
      transform: translateY(-12px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }
  @keyframes toast-in-top-center {
    from {
      opacity: 0;
      transform: translate(-50%, -12px);
    }
    to {
      opacity: 1;
      transform: translate(-50%, 0);
    }
  }
  .toast .mark {
    flex-shrink: 0;
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: var(--radius-pill);
    background: var(--tone-soft);
    color: var(--tone);
  }
  .toast .words {
    flex-grow: 1;
    min-width: 0;
    padding-top: 3px;
    line-height: 1.4;
    font-weight: 500;
    overflow-wrap: anywhere;
    user-select: text;
  }
  .toast .undo {
    flex-shrink: 0;
    height: 24px;
    padding: 0 12px;
    border-radius: var(--radius-pill);
    background: var(--toast-undo-bg);
    border: 1px solid color-mix(in srgb, var(--tone) var(--toast-undo-border-tone), var(--toast-undo-border));
    color: var(--toast-text);
    font-size: var(--text-small);
    font-weight: 600;
  }
  .toast .undo:hover {
    background: var(--toast-undo-hover);
  }
  .toast .close {
    flex-shrink: 0;
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: var(--radius-pill);
    color: var(--toast-text2);
  }
  .toast .close:hover {
    opacity: 1;
    color: var(--toast-text);
    background: var(--toast-close-hover);
  }
  .toast .undo:focus-visible,
  .toast .close:focus-visible {
    outline: 2px solid var(--toast-focus);
    outline-offset: 2px;
  }
  .toast .time {
    position: absolute;
    left: var(--toast-stripe);
    right: 0;
    bottom: 0;
    height: 2px;
    background: var(--tone);
    opacity: 0.72;
    transform-origin: left;
    animation: toast-time linear forwards;
  }
  .toast:hover .time {
    animation-play-state: paused;
  }
  @keyframes toast-time {
    to {
      transform: scaleX(0);
    }
  }
  .foot {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-top: 2px;
  }
  .back {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 0 2px;
    font-size: var(--text-small);
    line-height: 1.4;
    color: var(--text2);
  }
  .back > :global(svg) {
    margin-top: 1px;
  }
  .note {
    flex-grow: 1;
    min-width: 0;
    font-size: var(--text-caption);
    line-height: 1.35;
    color: var(--text2);
  }
  /* A fix's plan: numbered steps in words, above the commands they run. */
  .steps {
    margin: 0 0 0 58px;
    padding: 4px 12px;
    list-style: none;
    border-radius: var(--radius-l);
    background: var(--panel);
    border: 0.5px solid var(--panel-border);
    display: flex;
    flex-direction: column;
  }
  .step {
    display: flex;
    gap: 10px;
    align-items: flex-start;
    padding: 6px 0;
    line-height: 1.6;
  }
  .step + .step {
    border-top: 0.5px solid var(--sep);
  }
  .num {
    width: 20px;
    height: 20px;
    margin-top: 1px;
    flex-shrink: 0;
    border-radius: var(--radius-pill);
    display: grid;
    place-items: center;
    font-size: var(--text-caption);
    font-weight: 700;
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--plate-0, var(--accent-ink));
  }
  .step-words {
    min-width: 0;
    display: flex;
    flex-direction: column;
    overflow-wrap: anywhere;
  }
  .step-sub {
    font-size: var(--text-small);
    line-height: 1.4;
    color: var(--text2);
  }
  .step-head {
    font-weight: 600;
    font-style: normal;
  }
  .step-head:not(:first-child) {
    margin-top: 6px;
  }
  .back-button {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .button {
    min-width: 96px;
    padding: 0 16px;
  }
</style>
