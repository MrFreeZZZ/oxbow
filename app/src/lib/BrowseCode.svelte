<script lang="ts">
  import { defaultKeymap } from "@codemirror/commands";
  import { Compartment, EditorState } from "@codemirror/state";
  import { EditorView, drawSelection, keymap, lineNumbers } from "@codemirror/view";
  import { untrack } from "svelte";
  import { browseText } from "./browseTree";
  import { codeEditorSyntax, codeEditorTheme } from "./codeEditorTheme";
  import { prefs } from "./prefs.svelte";
  import { useRepoScope } from "./repoScope";

  let { path, text }: { path: string; text: string | null } = $props();
  let host = $state<HTMLDivElement>();
  let editor = $state.raw<EditorView>();
  const tabs = new Compartment();
  const scope = useRepoScope();

  $effect(() => {
    if (!host || text === null) return;
    const name = path;
    const doc = browseText(text);
    const view = new EditorView({
      parent: host,
      doc,
      extensions: [
        codeEditorTheme,
        lineNumbers(),
        drawSelection(),
        keymap.of(defaultKeymap),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.contentAttributes.of({ tabindex: "0", "aria-label": name, "aria-readonly": "true" }),
        tabs.of(EditorState.tabSize.of(untrack(() => prefs.get("oxbow.text.tabWidth")))),
        EditorState.lineSeparator.of("\n"),
        codeEditorSyntax(name, undefined, scope.isActive),
      ],
    });
    editor = view;

    return () => {
      view.destroy();
      editor = undefined;
    };
  });

  $effect(() => {
    const width = prefs.get("oxbow.text.tabWidth");
    editor?.dispatch({ effects: tabs.reconfigure(EditorState.tabSize.of(width)) });
  });
</script>

{#if text !== null}
  <div class="code selectable" bind:this={host}></div>
{/if}

<style>
  .code {
    flex-grow: 1;
    min-height: 0;
    background: var(--surface-code);
  }
</style>
