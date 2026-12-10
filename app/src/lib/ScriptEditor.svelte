<script lang="ts">
  import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
  import { Annotation, Compartment, Transaction } from "@codemirror/state";
  import { EditorView, drawSelection, keymap, placeholder as hint } from "@codemirror/view";
  import { onMount, untrack } from "svelte";
  import { codeEditorSyntax, codeEditorTheme } from "./codeEditorTheme";

  let { path, value, label, placeholder, onedit }: {
    path: string;
    value: string;
    label: string;
    placeholder?: string;
    onedit: (value: string) => void;
  } = $props();

  let host: HTMLDivElement;
  let view = $state.raw<EditorView>();
  let synced = "";
  const grammar = new Compartment();
  const attributes = new Compartment();
  const externalText = Annotation.define<boolean>();
  const fieldAttributes = (label: string, placeholder: string | undefined) => [
    hint(placeholder ?? ""),
    EditorView.contentAttributes.of({ "aria-label": label, spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
  ];
  // The sheet handles Mod+Enter. Tab still moves focus between its fields.
  const scriptKeys = [...historyKeymap, ...defaultKeymap.filter((binding) => binding.key !== "Mod-Enter")];
  const theme = EditorView.theme({
    ".cm-content": { padding: "6px 0" },
    ".cm-line": { padding: "0 10px" },
  });

  onMount(() => {
    synced = value;
    const editor = new EditorView({
      parent: host,
      doc: value,
      extensions: [
        codeEditorTheme,
        grammar.of([]),
        attributes.of([]),
        theme,
        EditorView.lineWrapping,
        drawSelection(),
        history(),
        keymap.of(scriptKeys),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !update.transactions.some((tr) => tr.annotation(externalText))) {
            synced = update.state.doc.toString();
            onedit(synced);
          }
        }),
      ],
    });
    view = editor;
    return () => { view = undefined; editor.destroy(); };
  });

  $effect(() => {
    const next = value;
    if (next === synced) return;
    untrack(() => {
      if (!view) return;
      const doc = view.state.toText(next);
      synced = next;
      if (!doc.eq(view.state.doc)) view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: doc },
        annotations: [externalText.of(true), Transaction.addToHistory.of(false)],
      });
    });
  });

  $effect(() => {
    view?.dispatch({ effects: grammar.reconfigure(codeEditorSyntax(path)) });
  });
  $effect(() => {
    view?.dispatch({ effects: attributes.reconfigure(fieldAttributes(label, placeholder)) });
  });
</script>

<div class="script-editor selectable" bind:this={host}></div>

<style>
  .script-editor {
    height: calc(4 * var(--code-line) + 14px);
    min-height: 84px;
    border-radius: var(--radius-m);
    border: 1px solid var(--sep);
    background: var(--code-bg, var(--win));
    overflow: hidden;
    resize: vertical;
  }
  .script-editor:focus-within {
    border-color: var(--accent);
    box-shadow: var(--focus-ring);
  }
</style>
