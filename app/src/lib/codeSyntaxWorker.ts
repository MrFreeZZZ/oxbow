import { syntaxLanguage, syntaxResumeKey, type SyntaxBlock, type SyntaxBoundary, type SyntaxCheckpoint, type SyntaxMessage, type SyntaxRequest, type SyntaxWorkerInput } from "./browseCodeSyntax.ts";
import { syntaxPalette } from "./syntaxPalette.ts";
import { isExternalSyntaxKey, isImportedSyntaxTheme, syntaxThemeKey, type ExternalSyntaxTheme } from "./diffSyntaxThemes.ts";

const WATCHDOG_MS = 3_000;
const WORKER_IDLE_MS = 180_000;
const MAX_LANGUAGES = 8;

type ReadOptions = { signal: AbortSignal; budgetMs?: number; maxLine?: number; endOffset?: number; fromBlock?: number; resume?: number; inherit?: SyntaxCheckpoint; theme?: string; skipBrackets?: boolean; onGeneration?: (generation: number) => void };
type ActiveRead = { id: number; stop: () => void; finish: (done: boolean) => void; accept: (block: SyntaxBlock) => void; restart: () => void };

export function createSyntaxWorker(watchdogMs = WATCHDOG_MS, palette = syntaxPalette) {
  let worker: Worker | undefined;
  let selected: string | undefined;
  let external: ExternalSyntaxTheme | undefined;
  let sentTheme: string | undefined;
  let sentColors = 0;
  let unsubscribe: (() => void) | undefined;
  let requestId = 0;
  let generation = 0;
  const checkpoints = new Map<string, SyntaxBoundary[]>();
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
      worker = new Worker(new URL("./browseCode.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = receive;
      worker.onerror = failed;
      worker.onmessageerror = failed;
      unsubscribe = palette.onReset(resetPalette);
    }
    const colors = palette.colors;
    if (colors.length > sentColors) {
      worker.postMessage(sentColors ? { ink: colors.slice(sentColors), start: sentColors } : { ink: colors });
      sentColors = colors.length;
    }
    if (external && sentTheme !== external.key) {
      worker.postMessage({ activeTheme: external } satisfies SyntaxWorkerInput);
      sentTheme = external.key;
    }
    return worker;
  }

  function failed() {
    clearWatchdog();
    disposeWorker();
    cancellation = undefined;
    if (active) active.finish(false);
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
    else if ("done" in data) active.finish(true);
    else {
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
    /** Call this before publishing the render key to theme observers. */
    setTheme(value: string | ExternalSyntaxTheme) {
      const key = typeof value === "string" ? value : value.key;
      if (key === selected) return;
      if (isExternalSyntaxKey(key) !== (typeof value !== "string")) throw new Error("Missing syntax theme data");
      external = typeof value === "string" ? undefined : palette.prepare(value);
      if (!external) palette.release();
      selected = key;
      cancelReads();
    },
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
    read(path: string, text: string, onBlock: (block: SyntaxBlock) => boolean | void, options: ReadOptions) {
      const { signal, budgetMs, maxLine, endOffset = text.length, fromBlock, resume, inherit, theme = selected, skipBrackets, onGeneration } = options;
      if (selected && theme && syntaxThemeKey(theme) !== syntaxThemeKey(selected)) return Promise.resolve(false);
      const end = Math.min(endOffset, text.length);
      const language = syntaxLanguage(path);
      if (signal.aborted || end <= 0 || !language) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        const finish = (done: boolean) => {
          clearTimeout(deadline);
          signal.removeEventListener("abort", stop);
          if (active?.finish === finish) {
            active = undefined;
            if (cancellation === undefined) clearWatchdog();
          }
          resolve(done);
          next();
        };
        const stop = () => {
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
          const id = ++requestId;
          const key = resume === undefined ? undefined : syntaxResumeKey(resume, path, syntaxThemeKey(theme), skipBrackets);
          let boundaries = (key && checkpoints.get(key)) || [];
          const retainBoundaries = () => {
            if (!key) return;
            checkpoints.delete(key);
            checkpoints.set(key, boundaries);
            if (checkpoints.size > 16) checkpoints.delete(checkpoints.keys().next().value!);
          };
          active = {
            id, finish, stop,
            accept: (block) => {
              if (key && block.checkpoints) {
                boundaries = block.checkpoints;
                retainBoundaries();
              }
              if (onBlock(block) === false && active?.id === id) stop();
            },
            restart: () => {
              boundaries = [];
              if (key) checkpoints.delete(key);
              generation++;
              clearWatchdog();
              watchProgress();
              try { send(); } catch { failed(); }
            },
          };
          function send(checkpoint?: SyntaxBoundary) {
            onGeneration?.(generation);
            worker!.postMessage({
              id, path, text: text.slice(checkpoint?.offset ?? 0, end), maxLine, fromBlock,
              resume, inherit, checkpoint, ...(theme && { theme, skipBrackets }),
            } satisfies SyntaxRequest);
          }
          try {
            if (languages.size >= MAX_LANGUAGES && !languages.has(language)) {
              disposeWorker();
              boundaries = [];
            }
            clearTimeout(idle);
            idle = undefined;
            workerOf();
            languages.add(language);
            if (boundaries.length) retainBoundaries();
            if (budgetMs !== undefined) deadline = setTimeout(stop, budgetMs);
            watchProgress();
            let checkpoint: SyntaxBoundary | undefined;
            for (const boundary of boundaries) {
              if (boundary.block > (fromBlock ?? 0) || boundary.offset >= end) break;
              checkpoint = boundary;
            }
            send(checkpoint);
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

export const codeSyntaxWorker = createSyntaxWorker();
