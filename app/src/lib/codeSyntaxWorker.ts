import { samePartial, syntaxLanguage, syntaxResumeKey, type PartialBoundary, type SyntaxBlock, type SyntaxBoundary, type SyntaxCheckpoint, type SyntaxMessage, type SyntaxRequest, type SyntaxWorkerInput } from "./browseCodeSyntax.ts";
import { chooseDiffEngine, type SyntaxEngine, type WasmEngine } from "./diffSyntaxEngine.ts";
import { syntaxPalette } from "./syntaxPalette.ts";
import { isExternalSyntaxKey, isImportedSyntaxTheme, syntaxThemeKey, type ExternalSyntaxTheme } from "./diffSyntaxThemes.ts";

const WATCHDOG_MS = 3_000;
const WORKER_IDLE_MS = 180_000;
const MAX_LANGUAGES = 8;

type ReadOptions = { signal: AbortSignal; diff?: { run: object; mac: boolean }; partial?: PartialBoundary; budgetMs?: number; maxLine?: number; endOffset?: number; fromBlock?: number; resume?: number; inherit?: SyntaxCheckpoint; theme?: string; skipBrackets?: boolean; onGeneration?: (generation: number, budgetMs?: number) => void };
type ReadArgs = [path: string, text: string, onBlock: (block: SyntaxBlock) => boolean | void, options: ReadOptions];
type ActiveRead = { id: number; language: string; stop: () => void; finish: (done: boolean, failed?: boolean) => void; accept: (block: SyntaxBlock) => void; restart: () => void };

type Selection = { key?: string; external?: ExternalSyntaxTheme };

function createClient(engine: SyntaxEngine, selection: Selection, watchdogMs: number, palette: typeof syntaxPalette) {
  let worker: Worker | undefined;
  let available = true;
  const ready = new Set<string>();
  let checkpointTheme: string | undefined;
  let sentTheme: string | undefined;
  let sentColors = 0;
  let unsubscribe: (() => void) | undefined;
  let requestId = 0;
  let generation = 0;
  const checkpoints = new Map<string, { full: SyntaxBoundary[]; partial?: PartialBoundary }>();
  let active: ActiveRead | undefined;
  let cancellation: number | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const queue = new Map<() => void, () => void>();
  const languages = new Set<string>();

  function clearWatchdog() {
    clearTimeout(watchdog);
    watchdog = undefined;
  }

  function disposeWorker() {
    clearTimeout(idle);
    idle = undefined;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
      worker = undefined;
    }
    unsubscribe?.();
    unsubscribe = undefined;
    sentColors = 0;
    sentTheme = undefined;
    generation++;
    checkpoints.clear();
    languages.clear();
    ready.clear();
  }

  function cancelReads() {
    for (const stop of queue.values()) stop();
    active?.stop();
  }

  function resetPalette() {
    cancelReads();
    clearWatchdog();
    cancellation = undefined;
    disposeWorker();
  }

  function workerOf() {
    if (!worker) {
      worker = new Worker(new URL("./browseCode.worker.ts", import.meta.url), { type: "module", name: engine });
      worker.onmessage = receive;
      const instance = worker;
      worker.onerror = worker.onmessageerror = () => { if (worker === instance) failed(); };
      unsubscribe = palette.onReset(resetPalette);
    }
    const colors = palette.colors;
    if (colors.length > sentColors) {
      worker.postMessage(sentColors ? { ink: colors.slice(sentColors), start: sentColors } : { ink: colors });
      sentColors = colors.length;
    }
    const { external } = selection;
    if (external && sentTheme !== external.key) {
      worker.postMessage({ activeTheme: external } satisfies SyntaxWorkerInput);
      sentTheme = external.key;
    }
    return worker;
  }

  function failed() {
    if (engine !== "javascript") available = false;
    clearWatchdog();
    disposeWorker();
    cancellation = undefined;
    if (active) active.finish(false, true);
    else next();
  }

  function watchProgress() {
    watchdog ??= setTimeout(failed, watchdogMs);
  }

  function receive({ data }: MessageEvent<SyntaxMessage>) {
    if (data.id === cancellation) {
      cancellation = undefined;
      clearWatchdog();
      next();
      return;
    }
    if (data.id !== active?.id) return;
    if ("failed" in data) failed();
    else if ("restart" in data) active.restart();
    else if ("incomplete" in data) active.finish(false);
    else if ("done" in data) {
      if (data.tokenized) ready.add(active.language);
      active.finish(true);
    } else {
      clearWatchdog();
      watchProgress();
      active.accept(data);
    }
  }

  function next() {
    if (active || cancellation !== undefined) return;
    const start = queue.keys().next().value;
    if (start) {
      queue.delete(start);
      start();
    } else if (worker) {
      clearTimeout(idle);
      idle = setTimeout(disposeWorker, WORKER_IDLE_MS);
    }
  }

  return {
    cancelReads,
    get available() { return available; },
    isReady: (language: string) => ready.has(language),
    warmupTheme(value: string | ExternalSyntaxTheme) {
      try {
        const theme = typeof value === "string" ? syntaxThemeKey(value)
          : isExternalSyntaxKey(value.key) ? palette.prepare(value, true) : undefined;
        if (!theme || (typeof theme === "string" && !isImportedSyntaxTheme(theme))) return;
        workerOf().postMessage({ warmupTheme: theme } satisfies SyntaxWorkerInput);
        next();
      } catch {
        if (!active && cancellation === undefined) disposeWorker();
      }
    },
    read([path, text, onBlock, options]: ReadArgs, fallback?: (budgetMs?: number) => Promise<boolean>) {
      const { signal, budgetMs, maxLine, endOffset = text.length, fromBlock, resume, inherit, theme = selection.key, skipBrackets, onGeneration } = options;
      if (selection.key && theme && syntaxThemeKey(theme) !== syntaxThemeKey(selection.key)) return Promise.resolve(false);
      const end = Math.min(endOffset, text.length);
      const language = syntaxLanguage(path);
      if (signal.aborted || end <= 0 || !language) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        let started: number | undefined;
        const finish = (done: boolean, failed = false) => {
          clearTimeout(deadline);
          signal.removeEventListener("abort", stop);
          if (active?.finish === finish) {
            active = undefined;
            if (cancellation === undefined) clearWatchdog();
          }
          if (failed && fallback && !signal.aborted) {
            // Queue time is free. The replay pays for everything from worker creation onward.
            const spent = started === undefined ? 0 : performance.now() - started;
            resolve(budgetMs === undefined ? fallback() : spent < budgetMs && fallback(budgetMs - spent));
          } else resolve(done);
          next();
        };
        const stop = () => {
          fallback = undefined;
          if (active?.finish === finish) {
            try {
              clearWatchdog();
              watchProgress();
              cancellation = ++requestId;
              worker?.postMessage({ id: cancellation, cancel: true } satisfies SyntaxRequest);
            } catch {
              failed();
              return;
            }
          } else {
            queue.delete(start);
          }
          finish(false);
        };
        const start = () => {
          if (!available) return finish(false, true);
          const id = ++requestId;
          if (engine === "rust" && checkpointTheme !== theme) {
            checkpoints.clear();
            checkpointTheme = theme;
          }
          const key = resume === undefined ? undefined : syntaxResumeKey(resume, path, syntaxThemeKey(theme), skipBrackets);
          let boundaries = key ? checkpoints.get(key) : undefined;
          let checkpoint: SyntaxBoundary | undefined;
          let partial: PartialBoundary | undefined;
          const retainBoundaries = () => {
            if (!key || !boundaries) return;
            checkpoints.delete(key);
            checkpoints.set(key, boundaries);
            if (checkpoints.size > 16) checkpoints.delete(checkpoints.keys().next().value!);
          };
          active = {
            id, language, finish, stop,
            accept: (block) => {
              if (key && block.checkpoints) {
                boundaries = { full: block.checkpoints, partial: block.partial };
                retainBoundaries();
              }
              if (onBlock(block) === false && active?.id === id) stop();
            },
            restart: () => {
              // An expired partial can still have a live full checkpoint. Keep the original deadline.
              if (!partial) checkpoint = undefined;
              partial = undefined;
              boundaries = undefined;
              if (key) checkpoints.delete(key);
              generation++;
              clearWatchdog();
              watchProgress();
              try {
                reportGeneration();
                send();
              } catch { failed(); }
            },
          };
          function reportGeneration(budget?: number) {
            // Distinguish a replay on JS from a stalled retry in the WASM worker.
            onGeneration?.(engine !== "javascript" ? -1 - generation : generation, budget);
          }
          function send() {
            worker!.postMessage({
              id, path, text: text.slice(partial?.offset ?? checkpoint?.offset ?? 0, end), maxLine, fromBlock,
              resume, inherit, checkpoint: partial ? undefined : checkpoint, partial,
              savePartial: !!options.diff && end < text.length, ...(theme && { theme, skipBrackets }),
            } satisfies SyntaxRequest);
          }
          try {
            if (languages.size >= MAX_LANGUAGES && !languages.has(language)) {
              disposeWorker();
              boundaries = undefined;
            }
            clearTimeout(idle);
            idle = undefined;
            if (fallback) started = performance.now();
            reportGeneration(budgetMs);
            if (budgetMs !== undefined) deadline = setTimeout(stop, budgetMs);
            workerOf();
            languages.add(language);
            if (boundaries) retainBoundaries();
            watchProgress();
            for (const boundary of boundaries?.full ?? []) {
              if (boundary.block > (fromBlock ?? 0) || boundary.offset >= end) break;
              checkpoint = boundary;
            }
            const requested = options.partial;
            if (options.diff && requested && requested.block === (fromBlock ?? 0) && requested.offset < end
              && requested.throughLine < (maxLine ?? Infinity) && samePartial(boundaries?.partial, requested)) {
              partial = requested;
            }
            send();
          } catch {
            failed();
          }
        };
        signal.addEventListener("abort", stop, { once: true });
        queue.set(start, stop);
        next();
      });
    },
  };
}

export function createSyntaxWorker(watchdogMs = WATCHDOG_MS, palette = syntaxPalette, wasmEngine: WasmEngine = "oniguruma") {
  const selection: Selection = {};
  const js = createClient("javascript", selection, watchdogMs, palette);
  const wasm = createClient(wasmEngine, selection, watchdogMs, palette);
  const engines = new WeakMap<object, SyntaxEngine>();

  return {
    /** Call this before publishing the render key to theme observers. */
    setTheme(value: string | ExternalSyntaxTheme) {
      const key = typeof value === "string" ? value : value.key;
      if (key === selection.key) return;
      if (isExternalSyntaxKey(key) !== (typeof value !== "string")) throw new Error("Missing syntax theme data");
      selection.external = typeof value === "string" ? undefined : palette.prepare(value);
      if (!selection.external) palette.release();
      selection.key = key;
      js.cancelReads();
      wasm.cancelReads();
    },
    warmupTheme: js.warmupTheme,
    read(...args: ReadArgs) {
      const [path, text, accept, options] = args;
      const { diff, signal } = options;
      if (!diff || !wasm.available || signal.aborted) return js.read(args);
      let engine = engines.get(diff.run);
      if (!engine) {
        const language = syntaxLanguage(path);
        if (!language) return Promise.resolve(false);
        engine = chooseDiffEngine(language, diff.mac, js.isReady(language), wasm.available, wasmEngine);
        engines.set(diff.run, engine);
      }
      if (engine === "javascript") return js.read(args);

      // JS replays the prefix to rebuild its stack. Keep progress before the requested
      // window, but suppress replays of blocks already published inside it.
      const first = options.fromBlock ?? 0;
      let fromBlock = first;
      return wasm.read([path, text, block => {
        fromBlock = Math.max(fromBlock, block.block + 1);
        return accept(block);
      }, options], budgetMs => js.read([path, text, block => {
        if (block.block < first || block.block >= fromBlock) return accept(block);
      }, { ...options, fromBlock, budgetMs, partial: undefined }]));
    },
  };
}

export const codeSyntaxWorker = createSyntaxWorker(WATCHDOG_MS, syntaxPalette,
  import.meta.env?.VITE_DIFF_WASM === "rust" ? "rust" : "oniguruma");
