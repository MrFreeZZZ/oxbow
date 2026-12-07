<script lang="ts">
  import { defaultKeymap } from "@codemirror/commands";
  import { Compartment, EditorState, RangeSetBuilder, StateEffect, Text } from "@codemirror/state";
  import { Decoration, EditorView, ViewPlugin, drawSelection, keymap, lineNumbers, type ViewUpdate } from "@codemirror/view";
  import { untrack } from "svelte";
  import { SYNTAX_BLOCK_LINES, syntaxRoles, type SyntaxBlock, type SyntaxRequest } from "./browseCodeSyntax";
  import { codeEditorTheme } from "./codeEditorTheme";
  import { prefs } from "./prefs.svelte";

  let { path, lines }: { path: string; lines: string[] | null } = $props();
  let host = $state<HTMLDivElement>();
  let editor = $state.raw<EditorView>();
  let worker: Worker | undefined;
  let requestId = 0;
  const tabs = new Compartment();
  const refreshSyntax = StateEffect.define<null>();
  const marks = syntaxRoles.map((role) => Decoration.mark({ class: `syn-${role}` }));

  $effect(() => () => worker?.terminate());

  $effect(() => {
    if (!host || !lines) return;
    const name = path;
    const doc = Text.of(lines);
    const blocks = new Map<number, Uint32Array>();
    const blockAt = (offset: number) => Math.floor((doc.lineAt(offset).number - 1) / SYNTAX_BLOCK_LINES);
    function decorate(view: EditorView) {
      const visible = new RangeSetBuilder<Decoration>();
      for (const { from, to } of view.visibleRanges) {
        for (let block = blockAt(from); block <= blockAt(to); block++) {
          const ranges = blocks.get(block);
          if (!ranges) continue;
          for (let i = 0; i < ranges.length && ranges[i] < to; i += 3) {
            if (ranges[i + 1] > from) visible.add(Math.max(from, ranges[i]), Math.min(to, ranges[i + 1]), marks[ranges[i + 2]]);
          }
        }
      }
      return visible.finish();
    }
    const highlighting = ViewPlugin.fromClass(class {
      decorations;
      constructor(view: EditorView) { this.decorations = decorate(view); }
      update(update: ViewUpdate) {
        if (update.viewportChanged || update.transactions.some((tr) => tr.effects.some((effect) => effect.is(refreshSyntax)))) {
          this.decorations = decorate(update.view);
        }
      }
    }, { decorations: (plugin) => plugin.decorations });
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
        highlighting,
      ],
    });
    editor = view;

    const id = ++requestId;
    try {
      worker ??= new Worker(new URL("./browseCode.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }: MessageEvent<SyntaxBlock>) => {
        if (data.id !== id) return;
        blocks.set(data.block, data.ranges);
        if (data.block >= blockAt(view.viewport.from) && data.block <= blockAt(view.viewport.to)) {
          view.dispatch({ effects: refreshSyntax.of(null) });
        }
      };
      worker.postMessage({ id, path: name, text: doc.toString() } satisfies SyntaxRequest);
    } catch {
      // The editor can display and copy the document before highlighting is available.
    }
    return () => {
      if (worker) {
        worker.onmessage = null;
        worker.postMessage({ id: ++requestId, cancel: true } satisfies SyntaxRequest);
      }
      view.destroy();
      editor = undefined;
    };
  });

  $effect(() => {
    const width = prefs.get("oxbow.text.tabWidth");
    editor?.dispatch({ effects: tabs.reconfigure(EditorState.tabSize.of(width)) });
  });
</script>

{#if lines}
  <div class="code selectable" bind:this={host}></div>
{/if}

<style>
  .code {
    flex-grow: 1;
    min-height: 0;
    background: var(--surface-code);
  }
</style>
