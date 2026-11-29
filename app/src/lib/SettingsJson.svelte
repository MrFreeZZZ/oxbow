<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
  import { json } from "@codemirror/lang-json";
  import { foldGutter, foldedRanges, foldKeymap, indentUnit, unfoldEffect } from "@codemirror/language";
  import { EditorState, StateField, Transaction } from "@codemirror/state";
  import { Decoration, EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, hoverTooltip, keymap, lineNumbers } from "@codemirror/view";
  import { useRepoScope } from "./repoScope";
  import { check, lineOf, segments } from "./jsonCheck";
  import { keys } from "./keys";
  import { knownSetting, prefs, problemOf } from "./prefs.svelte";
  import { load } from "./settingsModel.svelte";

  const { api } = useRepoScope();
  let { text = $bindable(), baseline = $bindable() }: { text: string; baseline: { raw: string | null; text: string } } = $props();

  let error = $state<string | null>(null);
  let saving = $state(false);
  let host: HTMLDivElement;
  let view: EditorView | undefined;
  let caret = $state(0);
  let checked = $state.raw(check(untrack(() => text), knownSetting, problemOf));
  const dirty = $derived(text !== baseline.text);
  const errors = $derived(checked.problems.filter((p) => p.level === "error"));
  const described = $derived(checked.problems.find((p) => p.from <= caret && caret <= p.to) ?? errors[0] ?? checked.problems[0] ?? null);

  function analyze(state: EditorState) {
    const source = state.doc.toString();
    const result = check(source, knownSetting, problemOf);
    let offset = 0;
    const marks = segments(source, result).flatMap((piece) => {
      const from = offset;
      offset += piece.text.length;
      const level = piece.problem === null ? "" : result.problems[piece.problem].level;
      if (!level && piece.kind === "space") return [];
      return [Decoration.mark({ class: `t-${piece.kind} ${level}` }).range(from, offset)];
    });
    return { result, marks: Decoration.set(marks) };
  }

  const analysis = StateField.define({
    create: analyze,
    update: (current, tr) => tr.docChanged ? analyze(tr.state) : current,
    provide: (field) => EditorView.decorations.from(field, (current) => current.marks),
  });

  const theme = EditorView.theme({
    "&": { height: "100%", color: "var(--code-fg, var(--code))", fontSize: "var(--code-size)" },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": { overflow: "auto", fontFamily: "var(--code-font)", lineHeight: "var(--code-line)" },
    ".cm-content": { padding: "10px 0", caretColor: "var(--code-fg, var(--code))" },
    ".cm-line": { padding: "0 12px 0 8px" },
    ".cm-gutters": { backgroundColor: "var(--code-bg, var(--win))", border: "none", color: "var(--text2)" },
    ".cm-lineNumbers .cm-gutterElement": { minWidth: "32px", padding: "0 4px 0 8px" },
    ".cm-foldGutter .cm-gutterElement": { padding: "0 3px", cursor: "pointer" },
    ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "transparent" },
    "&.cm-focused .cm-activeLine, &.cm-focused .cm-activeLineGutter": { backgroundColor: "var(--hover-wash)", color: "var(--text)" },
    ".cm-cursor": { borderLeftColor: "var(--code-fg, var(--code))" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "color-mix(in srgb, var(--accent) 28%, transparent)",
    },
    ".cm-foldPlaceholder": { backgroundColor: "var(--field)", border: "none", color: "var(--text2)" },
    ".t-key": { color: "var(--syn-type, var(--code-fg))" },
    ".t-str": { color: "var(--syn-str, var(--code-fg))" },
    ".t-num": { color: "var(--syn-num, var(--code-fg))" },
    ".t-lit": { color: "var(--syn-kw, var(--code-fg))" },
    ".t-com": { color: "var(--syn-com, var(--code-fg))" },
    ".t-punct": { opacity: "0.75" },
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
    const editor = new EditorView({
      parent: host,
      doc: text,
      extensions: [
        json(),
        lineNumbers(),
        foldGutter({ openText: "▾", closedText: "▸" }),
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
          if (!update.docChanged) return;
          checked = update.state.field(analysis).result;
          text = update.state.doc.toString();
          error = null;
        }),
        analysis,
        theme,
      ],
    });
    view = editor;
    return () => { editor.destroy(); view = undefined; };
  });

  $effect(() => {
    const next = text;
    untrack(() => {
      if (!view || next === view.state.doc.toString()) return;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: next },
        annotations: Transaction.addToHistory.of(false),
      });
    });
  });

  function goTo(from: number, to: number) {
    if (!view) return;
    const effects = [EditorView.scrollIntoView(from, { y: "nearest", yMargin: 8 })];
    foldedRanges(view.state).between(from, to, (start, end) => { effects.push(unfoldEffect.of({ from: start, to: end })); });
    view.dispatch({ selection: { anchor: from, head: to }, effects });
    view.focus();
  }

  async function saveJson() {
    if (saving || !dirty) return;
    if (errors.length) {
      error = `Fix ${errors.length === 1 ? "the error" : `${errors.length} errors`} to save`;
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
  <div class="code selectable" bind:this={host}></div>
  <div class="json-bar">
    {#if error}
      <span class="error" role="alert">{error}</span>
    {:else if described}
      <button class="problem-link" class:warn={described.level === "warn"} onclick={() => goTo(described.from, described.to)} title="Go to it">
        Line {lineOf(text, described.from)}: {described.message}{#if checked.problems.length > 1}<span class="more">&nbsp;· {checked.problems.length - 1} more</span>{/if}
      </button>
    {:else}
      <span class="sub">{dirty ? "Not saved yet" : "Saved"}</span>
    {/if}
    <span class="spacer"></span>
    <button class="button small" disabled={saving || !dirty} onclick={() => ((text = baseline.text), (error = null))}>Revert</button>
    <button class="button small primary" disabled={saving || !dirty || errors.length > 0} onclick={saveJson} title={errors.length ? "Fix the errors underlined in red to save" : undefined}>Save <span class="keys">{keys("Mod+S")}</span></button>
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
