<script lang="ts">
  import { onMount, untrack, tick } from "svelte";
  import { EditorState, Compartment, StateEffect, type Range } from "@codemirror/state";
  import { EditorView, ViewPlugin, Decoration, drawSelection, lineNumbers, keymap, type ViewUpdate } from "@codemirror/view";
  import { defaultKeymap } from "@codemirror/commands";
  import { codeEditorTheme } from "../codeEditorTheme";
  import { prefs, effectiveCodeTheme } from "../prefs.svelte";
  import { logLinks, severity, timestamp, type DecodedLog } from "./logText";
  import { logAnchor, logChange, returnedToEnd } from "./logPosition";
  import type { Navigation } from "./view";

  let { data, pattern, hit, initialLine, restoreFocus, wrap, live, searching, follow = $bindable(), openHistory, openSource, name, sha, skipped }:
    Pick<Navigation, "openHistory" | "openSource"> & {
      initialLine?: number; restoreFocus?: boolean;
      data: DecodedLog; pattern: RegExp | null; hit?: number; wrap: boolean; live: boolean; searching: boolean;
      follow: boolean; name: string; sha: string; skipped: number;
    } = $props();

  let host: HTMLDivElement;
  let editor = $state.raw<EditorView>();
  const layout = new Compartment(), numbers = new Compartment(), repaint = StateEffect.define<null>();
  // With wrapping on, CM estimates unseen lines using the average line length.
  // A large jump just after expanding the pane can repeatedly move that estimate.
  // Keep the fixed-height map when every line already fits.
  let columns = $state(0);
  let endAtInput: number | undefined;
  let previous = "", guiding = false, lastError = -1;
  let paintState: { spans: DecodedLog["spans"]; pattern: RegExp | null; hit?: number; sha: string };

  function paint(view: EditorView) {
    const ranges: Range<Decoration>[] = [];
    const doc = view.state.doc;
    let seen = 0;
    for (const { from, to } of view.visibleRanges) {
      const through = doc.lineAt(to).number;
      for (let i = doc.lineAt(from).number; i <= through; i++) {
        const line = doc.line(i);
        const mark = (a: number, b: number, spec: Parameters<typeof Decoration.mark>[0]) => {
          if (b > a) ranges.push(Decoration.mark(spec).range(line.from + a, line.from + b));
        };
        if (i > seen) {
          seen = i;
          const level = severity(line.text);
          if (level) ranges.push(Decoration.line({class:"log-" + level}).range(line.from));
          const time = timestamp.exec(line.text)?.[0] ?? "";
          if (time) {
            mark(0, time.length, {class:"log-time"});
            // Search and ANSI marks can split the timestamp into multiple spans.
            if (time.length < line.length) mark(time.length-1, time.length, {class:"log-time-end"});
          }
          if (/^\s*\$ /.test(line.text.slice(time.length))) mark(time.length, line.length, {class:"log-command"});
          for (const part of paintState.spans.get(i) ?? []) mark(part.from, part.to, {attributes:{style:part.style}});
        }
        // CodeMirror also virtualizes the middle of very long, unwrapped lines.
        const start = Math.max(0, from - line.from - 1024);
        const text = line.text.slice(start, to - line.from + 1024);
        for (const link of logLinks(text, paintState.sha)) {
          if (link.from === 0 && start) continue;
          mark(start + link.from, start + link.to, {
            class:"log-link", tagName:"a", attributes:{
              "data-target":link.target, "data-line":String(link.line ?? ""), role:"link", tabindex:"0",
              "data-tooltip":link.line ? "Open " + link.target + ":" + link.line : "Show commit in History"
            }
          });
        }
        if (paintState.pattern) {
          for (const m of text.matchAll(paintState.pattern)) {
            const pos = start + m.index;
            mark(pos, pos + m[0].length, {class:line.from + pos === paintState.hit ? "log-match selected-match" : "log-match"});
          }
        }
      }
    }
    return Decoration.set(ranges, true);
  }

  const highlights = ViewPlugin.fromClass(class {
    decorations;
    constructor(view: EditorView) { this.decorations = paint(view); }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || u.transactions.some(t => t.effects.some(e => e.is(repaint)))) {
        this.decorations = paint(u.view);
      }
    }
  }, {decorations:p=>p.decorations});

  function activate(event: MouseEvent | KeyboardEvent) {
    const a = event.target instanceof Element && event.target.closest<HTMLElement>(".log-link");
    if (!a || !a.dataset.target || event.type === "click" && !window.getSelection()?.isCollapsed) return false;
    event.preventDefault();
    if (a.dataset.line) openSource(a.dataset.target, Number(a.dataset.line), sha);
    else openHistory(a.dataset.target);
    return true;
  }
  function anchor(view: EditorView) {
    const target = logAnchor(follow, hit, guiding ? data.error : -1);
    if (target === "snapshot") return view.scrollSnapshot();
    if (target === "end") return EditorView.scrollIntoView(view.state.doc.length, {y:"end", yMargin:4});
    return EditorView.scrollIntoView(Math.min(target, view.state.doc.length), {y:"center"});
  }
  export function readingLine() {
    if (!editor) return;
    const block = editor.lineBlockAtHeight(editor.scrollDOM.scrollTop);
    return editor.state.doc.lineAt(block.from).number + skipped;
  }
  export function jump() {
    if (!editor) return;
    endAtInput = undefined;
    guiding = true;
    editor.focus();
    if (data.error >= 0) editor.dispatch({effects:anchor(editor)});
  }
  function stop() {
    guiding = false;
    endAtInput = undefined;
    follow = false;
  }
  function lineGutter(offset: number) {
    return lineNumbers({formatNumber:n=>String(n + offset)});
  }
  function formatting(mode: boolean, width: number) {
    return [mode ? EditorView.lineWrapping : [], EditorState.tabSize.of(width)];
  }

  onMount(() => {
    previous = data.text;
    paintState = {spans:data.spans, pattern, hit, sha};
    const view = new EditorView({
      parent:host, doc:previous, extensions:[
        codeEditorTheme, numbers.of(lineGutter(skipped)), drawSelection(), highlights,
        EditorState.readOnly.of(true), EditorView.editable.of(false), EditorState.lineSeparator.of("\n"),
        EditorView.contentAttributes.of({tabindex:"0", "aria-label":name, "aria-readonly":"true", role:"textbox"}),
        layout.of(formatting(wrap,prefs.get("oxbow.text.tabWidth"))),
        EditorView.domEventHandlers({
          click:activate,
          keydown(e,view) {
            if (e.key === "Enter" && activate(e)) return true;
            if (/^(PageUp|PageDown|Home|End|Arrow\w+)$/.test(e.key)) stop();
            if (/^(PageDown|End|ArrowDown)$/.test(e.key)) endAtInput = scrollEnd();
            if (!e.shiftKey && !e.ctrlKey && !e.metaKey && ["PageUp","PageDown"].includes(e.key)) {
              const box = view.scrollDOM;
              box.scrollTop += (e.key === "PageUp" ? -1 : 1) * Math.max(1, box.clientHeight - view.defaultLineHeight);
              return true;
            }
            return false;
          }
        }),
        EditorView.updateListener.of(u => {
          if (u.selectionSet && !u.state.selection.main.empty) stop();
        }),
        keymap.of(defaultKeymap)
      ]
    });
    editor = view;
    const scroller = view.scrollDOM;
    scroller.classList.add("thin-scroll");
    // A resize can move the end up to the reader before ResizeObserver runs.
    function scrollEnd() {
      return scroller.scrollHeight - scroller.clientHeight;
    }
    function wheel(e: WheelEvent) {
      guiding = false;
      if (e.deltaY < 0) stop();
      if (e.deltaY > 0 && !follow) {
        endAtInput = scrollEnd();
        // Passive wheel events can arrive after the viewport has already moved.
        trackScroll();
      }
    }
    function pointerDown() {
      stop();
      endAtInput = scrollEnd();
    }
    function trackScroll() {
      // WebKit can clamp scrollLeft while CodeMirror swaps out all visible lines.
      const content = view.contentDOM;
      if (!wrap && scroller.scrollLeft > 0) {
        if (!content.style.minWidth) content.style.minWidth = content.offsetWidth + "px";
      } else if (content.style.minWidth) content.style.minWidth = "";
      if (!live || follow || searching || !view.state.selection.main.empty) return;
      if (returnedToEnd(endAtInput, scroller.scrollTop, scrollEnd())) follow = true;
    }
    scroller.addEventListener("scroll",trackScroll);
    scroller.addEventListener("wheel",wheel,{passive:true});
    scroller.addEventListener("pointerdown",pointerDown);

    // A wider pane can collapse wrapped lines and clamp scrollTop before
    // ResizeObserver runs. Give CodeMirror an anchor before it measures.
    let lastWidth = 0, lastHeight = 0;
    function anchorResize() {
      if (editor !== view) return;
      const width = scroller.clientWidth, height = scroller.clientHeight;
      if (!width || !height || width === lastWidth && height === lastHeight) return;
      endAtInput = undefined;
      const reflow = wrap && width !== lastWidth;
      lastWidth = width;
      lastHeight = height;
      // Showing the horizontal scrollbar changes only the height. A deferred
      // snapshot would overwrite the first horizontal scroll with its old x.
      if (reflow || follow || hit != null || guiding) view.dispatch({effects:anchor(view)});
    }
    window.addEventListener("resize",anchorResize);
    const gutters = scroller.querySelector<HTMLElement>(".cm-gutters");
    // Keep horizontally scrolling output behind the same window image as the log.
    gutters?.classList.add("background-sticky");
    function measureColumns() {
      const room = scroller.clientWidth - (gutters?.offsetWidth ?? 0) - 24;
      columns = Math.max(0, Math.floor(room / view.defaultCharacterWidth));
    }
    const resize = new ResizeObserver(entries => {
      if (editor !== view) return;
      measureColumns();
      if (entries.some(e => e.target === scroller)) anchorResize();
      if (follow && scroller.clientHeight) scroller.scrollTop = scroller.scrollHeight;
    });
    resize.observe(scroller);
    if (gutters) resize.observe(gutters);
    resize.observe(view.contentDOM);
    const line = initialLine, focus = restoreFocus;
    const frame = requestAnimationFrame(() => {
      if (editor !== view) return;
      if (line != null && !follow) {
        const n = Math.min(view.state.doc.lines, Math.max(1, line - skipped));
        view.dispatch({effects:EditorView.scrollIntoView(view.state.doc.line(n).from,{y:"start",yMargin:0})});
      }
      if (focus) view.focus();
    });
    return () => {
      window.removeEventListener("resize",anchorResize);
      cancelAnimationFrame(frame);
      resize.disconnect();
      scroller.removeEventListener("scroll",trackScroll);
      scroller.removeEventListener("wheel",wheel);
      scroller.removeEventListener("pointerdown",pointerDown);
      editor = undefined;
      view.destroy();
    };
  });

  $effect(() => {
    const view = editor, offset = skipped;
    if (view) untrack(() => view.dispatch({effects:numbers.reconfigure(lineGutter(offset))}));
  });
  const needsWrap = $derived(wrap && data.maxColumns > columns);
  $effect(() => {
    const view = editor, mode = needsWrap, width = prefs.get("oxbow.text.tabWidth");
    effectiveCodeTheme();
    prefs.get("oxbow.console.font") || prefs.get("oxbow.text.font");
    prefs.get("oxbow.console.fontSize"); prefs.get("oxbow.console.lineHeight");
    if (!view) return;
    view.contentDOM.style.minWidth = "";
    untrack(() => view.dispatch({effects:[layout.reconfigure(formatting(mode,width)),anchor(view)]}));
    void tick().then(() => { if (view === editor) view.requestMeasure(); });
  });
  $effect(() => {
    const view = editor, log = data, patternNow = pattern, active = hit, tail = follow, revision = sha;
    if (!view) return;
    untrack(() => {
      const changes = logChange(previous, log.text);
      const findChanged = paintState.pattern !== patternNow || paintState.hit !== active;
      if (changes || findChanged || tail) endAtInput = undefined;
      const initialError = lastError !== log.error;
      lastError = log.error;
      paintState = {spans:log.spans, pattern:patternNow, hit:active, sha:revision};
      const effects: StateEffect<unknown>[] = [repaint.of(null)];
      const target = active ?? (guiding && initialError ? log.error : -1);
      if (tail) effects.push(EditorView.scrollIntoView(log.text.length,{y:"end",yMargin:4}));
      else if (target >= 0 && (initialError || findChanged)) effects.push(EditorView.scrollIntoView(target,{y:"center"}));
      // CodeMirror otherwise keeps the bottom pinned when a resize exposes the last line.
      else if (changes && changes.from === previous.length) effects.push(view.scrollSnapshot());
      previous = log.text;
      view.dispatch({changes,effects});
    });
  });
</script>
<div class="log-editor numbered-code selectable" bind:this={host}></div>

<style>
  .log-editor{
    min-height:0;min-width:0;flex:1;overflow:hidden;border-top:1px solid var(--sep);background:var(--text-diff-surface);
    --code-font:var(--term-font);--code-size:var(--term-size);--code-line:var(--term-line);
    --log-ink:var(--code-fg);--log-pale:var(--text2);--log-red:var(--red);--log-green:var(--green);
    --log-orange:var(--orange);--log-blue:var(--accent-text);--log-purple:var(--theme-kw);--log-cyan:var(--theme-type);
  }
  .log-editor:focus-within{box-shadow:inset 0 0 0 1px var(--focus-color)}
  .log-editor :global(.cm-scroller){overscroll-behavior:contain}
  .log-editor :global(.cm-line.log-bad){background:var(--red-soft);color:var(--red)}
  .log-editor :global(.cm-line.log-warn){color:var(--orange)}
  .log-editor :global(.cm-line.log-good){color:var(--green)}
  .log-editor :global(.log-time){color:var(--accent-text);font-weight:400}
  .log-editor :global(.log-time-end){
    padding-inline-end:.5ch;margin-inline-end:.5ch;box-shadow:inset -1px 0 color-mix(in srgb,currentColor 40%,transparent);
  }
  .log-editor :global(.log-command){color:var(--theme-fn);font-weight:600}
  .log-editor :global(.log-link){color:var(--accent-text);text-decoration:underline;text-underline-offset:2px;cursor:pointer}
  .log-editor :global(.cm-line.log-bad .log-link){color:inherit}
  .log-editor :global(.log-link:hover){background:var(--accent-quiet)}
  .log-editor :global(.log-match){background:var(--found-bg)}
  .log-editor :global(.selected-match){background:var(--orange-soft);box-shadow:0 0 0 1px var(--found-ring)}
</style>
