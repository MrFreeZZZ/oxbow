<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
  import { json } from "@codemirror/lang-json";
  import { foldGutter, foldedRanges, foldKeymap, indentUnit, unfoldEffect } from "@codemirror/language";
  import { EditorState, StateField, Transaction } from "@codemirror/state";
  import { Decoration, EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, hoverTooltip, keymap, lineNumbers } from "@codemirror/view";
  import LucideIcon from "./LucideIcon.svelte";
  import { useRepoScope } from "./repoScope";
  import { codeEditorSyntax, codeEditorTheme } from "./codeEditorTheme";
  import { themeStore } from "./themeStore.svelte";
  import { check, lineOf } from "./jsonCheck";
  import { keys } from "./keys";
  import { knownSetting, patternMessage, prefs, problemOf } from "./prefs.svelte";
  import { load } from "./settingsModel.svelte";

  const { api } = useRepoScope();
  let { text = $bindable(), baseline = $bindable() }: { text: string; baseline: { raw: string | null; text: string } } = $props();

  let error = $state<string | null>(null);
  let saving = $state(false);
  let host: HTMLDivElement;
  let foldMarker: HTMLSpanElement;
  let unfoldMarker: HTMLSpanElement;
  let view: EditorView | undefined;
  let synced = "";
  let caret = $state(0);
  let validation = $state.raw<{ key: string; problem?: { key: string; index: number; message: string }; failed?: boolean } | null>(null);
  let queued = $state<string | null>(null);
  function validate(text: string) {
    return check(text, knownSetting, problemOf, themeStore.ready ? id => themeStore.resolve(id, "dark").id === id : undefined,
      validation?.problem);
  }
  let checked = $state.raw(untrack(() => validate(text)));
  const dirty = $derived(text !== baseline.text);
  const patternKey = $derived(checked.secretPatterns?.length ? JSON.stringify(checked.secretPatterns) : "");
  const checking = $derived(!!patternKey && validation?.key !== patternKey);
  const errors = $derived(checked.problems.filter((p) => p.level === "error"));
  const failed = $derived(!errors.length && !!patternKey && validation?.key === patternKey && validation.failed);
  const described = $derived(checked.problems.find((p) => p.from <= caret && caret <= p.to) ?? errors[0] ?? checked.problems[0] ?? null);

  function analyze(state: EditorState) {
    const text = state.doc.toString();
    const result = validate(text);
    const marks = result.problems.filter(({ from, to }) => from < to)
      .map(({ from, to, level }) => Decoration.mark({ class: level }).range(from, to));
    return { text, result, problem: validation?.problem, generation: themeStore.generation, ready: themeStore.ready, marks: Decoration.set(marks, true) };
  }

  const analysis = StateField.define({
    create: analyze,
    update: (current, tr) => tr.docChanged || current.problem !== validation?.problem || current.generation !== themeStore.generation || current.ready !== themeStore.ready
      ? analyze(tr.state) : current,
    provide: (field) => EditorView.decorations.from(field, (current) => current.marks),
  });

  const theme = EditorView.theme({
    ".cm-foldGutter .cm-gutterElement": { padding: "0 3px", cursor: "pointer" },
    ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "transparent" },
    "&.cm-focused .cm-activeLine, &.cm-focused .cm-activeLineGutter": { backgroundColor: "var(--hover-wash)" },
    "&.cm-focused .cm-activeLine": { color: "var(--text)" },
    ".cm-foldPlaceholder": { backgroundColor: "var(--field)", border: "none", color: "var(--text2)" },
    ".error, .warn": { textDecoration: "underline wavy", textDecorationThickness: "1px", textUnderlineOffset: "3px", textDecorationSkipInk: "none" },
    ".error": { textDecorationColor: "var(--danger)" },
    ".warn": { textDecorationColor: "var(--orange)" },
    ".cm-tooltip": {
      maxWidth: "360px", padding: "6px 10px", borderRadius: "var(--radius-m)", backgroundColor: "var(--glass)",
      border: "0.5px solid var(--glass-border)", boxShadow: "var(--glass-shadow)",
      WebkitBackdropFilter: "blur(20px)", backdropFilter: "blur(20px)",
      fontSize: "var(--text-small)",
    },
    ".tooltip-error": { color: "var(--danger)" },
    ".tooltip-warn": { color: "var(--orange)" },
  });

  onMount(() => {
    synced = text;
    const editor = new EditorView({
      parent: host,
      doc: text,
      extensions: [
        json(),
        lineNumbers(),
        foldGutter({ markerDOM: open => (open ? foldMarker : unfoldMarker).cloneNode(true) as HTMLSpanElement }),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        drawSelection(),
        history(),
        EditorState.tabSize.of(2),
        indentUnit.of("  "),
        EditorView.contentAttributes.of((view) => ({
          "aria-label": "settings.json",
          "aria-invalid": String(view.state.field(analysis).result.problems.some((p) => p.level === "error")),
          spellcheck: "false", autocorrect: "off", autocapitalize: "off",
        })),
        keymap.of([{ key: "Mod-s", run: () => { void saveJson(); return true; } }, indentWithTab, ...foldKeymap, ...historyKeymap, ...defaultKeymap]),
        hoverTooltip((view, pos, side) => {
          const problem = view.state.field(analysis).result.problems.find(({ from, to }) => side < 0 ? from < pos && pos <= to : from <= pos && pos < to);
          if (!problem) return null;
          return {
            pos: problem.from, end: problem.to, above: true,
            create: () => {
              const dom = document.createElement("div");
              dom.className = `tooltip-${problem.level}`;
              dom.textContent = problem.message;
              return { dom };
            },
          };
        }),
        EditorView.updateListener.of((update) => {
          caret = update.state.selection.main.head;
          const analyzed = update.state.field(analysis);
          checked = analyzed.result;
          if (!update.docChanged) return;
          queued = null;
          text = synced = analyzed.text;
          error = null;
        }),
        analysis,
        codeEditorTheme,
        codeEditorSyntax("settings.json"),
        theme,
      ],
    });
    view = editor;
    return () => { editor.destroy(); view = undefined; };
  });

  $effect(() => {
    const generation = themeStore.generation;
    const ready = themeStore.ready;
    untrack(() => {
      const current = view?.state.field(analysis);
      if (current && (current.generation !== generation || current.ready !== ready)) view?.dispatch({});
    });
  });

  $effect(() => {
    const next = text;
    if (next === synced) return;
    untrack(() => {
      if (!view) return;
      synced = next;
      const doc = view.state.toText(next);
      if (doc.eq(view.state.doc)) return;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: doc },
        annotations: Transaction.addToHistory.of(false),
      });
    });
  });

  $effect(() => {
    const key = patternKey;
    if (!checking) return;
    const patterns = untrack(() => checked.secretPatterns!);
    let active = true;
    const timer = setTimeout(async () => {
      let problem;
      try {
        const issue = await api.validateSecretPatterns(patterns);
        if (issue) {
          const item = patterns[issue.index];
          const message = problemOf("oxbow.secrets.patterns", [item]) ?? patternMessage(issue, item);
          problem = { key, index: issue.index, message };
        }
      } catch {
        if (!active || patternKey !== key) return;
        queued = null;
        validation = { key, failed: true };
        return;
      }
      if (!active || patternKey !== key) return;
      validation = { key, problem };
      if (problem) view?.dispatch({});
      const save = queued === text;
      queued = null;
      if (save && !problem) void saveJson();
    }, 150);
    return () => { active = false; clearTimeout(timer); };
  });

  function goTo(from: number, to: number) {
    if (!view) return;
    const effects = [EditorView.scrollIntoView(from, { y: "nearest", yMargin: 8 })];
    foldedRanges(view.state).between(from, to, (start, end) => { effects.push(unfoldEffect.of({ from: start, to: end })); });
    view.dispatch({ selection: { anchor: from, head: to }, effects });
    view.focus();
  }

  async function saveJson() {
    if (saving || (!dirty && !failed)) return;
    // Keep the link to the offending line visible on Mod+S.
    if (errors.length) return;
    if (checking || failed) {
      queued = dirty ? text : null;
      if (failed) validation = null;
      return;
    }
    const submitted = text;
    saving = true;
    try {
      const raw = await api.saveSettingsText(baseline.raw, submitted);
      baseline = { raw, text: submitted };
      error = null;
      load();
      prefs.reload();
    } catch (err) {
      error = String(err);
    } finally {
      saving = false;
    }
  }
</script>

<div class="json">
  <p class="banner">
    Only values that differ from the defaults are listed. Git’s own settings (identity, pull, default branch, signing) stay in ~/.gitconfig, where Settings writes them with
    <code>git config</code>.
  </p>
  <div hidden>
    <span class="marker" bind:this={foldMarker} data-tooltip="Fold line"><LucideIcon name="chevron-down" size={13} /></span>
    <span class="marker" bind:this={unfoldMarker} data-tooltip="Unfold line"><LucideIcon name="chevron-right" size={13} /></span>
  </div>
  <div class="code selectable" bind:this={host}></div>
  <div class="json-bar">
    {#if error}
      <span class="error" role="alert">{error}</span>
    {:else if failed}
      <span class="error" role="alert">Couldn’t check the patterns. Save to try again.</span>
    {:else if described}
      <button class={["problem-link", { warn: described.level === "warn" }]} onclick={() => goTo(described.from, described.to)} data-tooltip="Go to it">
        Line {lineOf(text, described.from)}: {described.message}{#if checked.problems.length > 1}<span class="more">&nbsp;· {checked.problems.length - 1} more</span>{/if}
      </button>
    {:else}
      <span class="sub">{checking ? queued ? "Saving…" : "Checking secret patterns…" : dirty ? "Not saved yet" : "Saved"}</span>
    {/if}
    <span class="spacer"></span>
    <button class="button small" disabled={saving || !dirty} onclick={() => ((text = baseline.text), (error = null))}>Revert</button>
    <button class="button small primary" disabled={saving || (!dirty && !failed) || checking || errors.length > 0} onclick={saveJson} data-tooltip={checking ? "Checking secret patterns…" : errors.length ? "Fix the errors underlined in red to save" : undefined}>Save <span class="keys">{keys("Mod+S")}</span></button>
  </div>
</div>

<style>
  .json {
    flex-grow: 1;
    min-height: 0;
    padding: 6px 30px 20px 28px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .banner {
    margin: 0;
    padding: 9px 12px;
    border-radius: var(--radius-l);
    background: var(--panel);
    border: 0.5px solid var(--panel-border);
    font-size: var(--text-small);
    line-height: 1.4;
    color: var(--text2);
  }

  .banner code {
    font-family: var(--mono);
    font-size: var(--text-caption);
  }

  .marker { display: inline-flex; vertical-align: middle; }

  .code {
    flex: 1 1 0;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    border-radius: var(--radius-l);
    border: 0.5px solid var(--panel-border);
    background: var(--code-bg, var(--win));
  }

  .problem-link {
    min-width: 0;
    padding: 0;
    background: none;
    font-size: var(--text-small);
    color: var(--danger);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    text-align: left;
  }

  .problem-link.warn {
    color: var(--orange);
  }

  .problem-link .more {
    color: var(--text2);
  }

  .json-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: var(--text-small);
  }

  .json-bar .error {
    color: var(--danger);
  }

  .keys {
    opacity: 0.7;
    font-weight: 400;
    margin-left: 4px;
  }

  .spacer {
    flex-grow: 1;
    align-self: stretch;
  }

  .sub {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: var(--text-caption);
    color: var(--text2);
  }

  .button.small {
    min-width: 72px;
  }
</style>
