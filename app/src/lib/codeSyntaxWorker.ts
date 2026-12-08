import { syntaxLanguage, type SyntaxBlock, type SyntaxCheckpoint, type SyntaxMessage, type SyntaxRequest, type SyntaxWorkerInput } from "./browseCodeSyntax.ts";
import diffSyntaxColors from "./diffSyntaxColors.json" with { type: "json" };
import { isImportedSyntaxTheme } from "./diffSyntaxThemes.ts";

const WATCHDOG_MS = 3_000;
const MAX_LANGUAGES = 8;
const MAX_THEMES = 4;

type ReadOptions = { signal: AbortSignal; budgetMs?: number; maxLine?: number; fromBlock?: number; resume?: number; inherit?: SyntaxCheckpoint; theme?: string; skipBrackets?: boolean };
type ActiveRead = { id: number; finish: (done: boolean) => void; accept: (block: SyntaxBlock) => void };

export function createSyntaxWorker(watchdogMs = WATCHDOG_MS) {
  let worker: Worker | undefined;
  let requestId = 0;
  let active: ActiveRead | undefined;
  let cancellation: number | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const queue = new Set<() => void>();
  const languages = new Set<string>();
  const themes = new Set<string>();

  function clearWatchdog() {
    clearTimeout(watchdog);
    watchdog = undefined;
  }

  function disposeWorker() {
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
      worker = undefined;
    }
    languages.clear();
    themes.clear();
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
    else if ("done" in data) active.finish(true);
    else {
      clearWatchdog();
      watchProgress();
      active.accept(data);
    }
  }

  function next() {
    if (active || cancellation !== undefined) return;
    const start = queue.values().next().value;
    if (start) {
      queue.delete(start);
      start();
    }
  }

  return {
    read(path: string, text: string, onBlock: (block: SyntaxBlock) => boolean | void, options: ReadOptions) {
      const { signal, budgetMs, maxLine, fromBlock, resume, inherit, theme, skipBrackets } = options;
      const language = syntaxLanguage(path);
      if (signal.aborted || !text || !language) return Promise.resolve(false);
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
              // Keep the watchdog armed until the worker acknowledges the cancellation.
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
          active = {
            id, finish,
            accept: (block) => {
              if (onBlock(block) === false && active?.id === id) stop();
            },
          };
          try {
            if ((languages.size >= MAX_LANGUAGES && !languages.has(language))
              || (isImportedSyntaxTheme(theme) && themes.size >= MAX_THEMES && !themes.has(theme))) disposeWorker();
            if (!worker) {
              worker = new Worker(new URL("./browseCode.worker.ts", import.meta.url), { type: "module" });
              worker.onmessage = receive;
              worker.onerror = failed;
              worker.onmessageerror = failed;
              worker.postMessage({ ink: diffSyntaxColors } satisfies SyntaxWorkerInput);
            }
            languages.add(language);
            if (isImportedSyntaxTheme(theme)) themes.add(theme);
            if (budgetMs !== undefined) deadline = setTimeout(stop, budgetMs);
            watchProgress();
            worker.postMessage({ id, path, text, maxLine, fromBlock, resume, inherit, ...(theme && { theme, skipBrackets }) } satisfies SyntaxRequest);
          } catch {
            failed();
          }
        };
        signal.addEventListener("abort", stop, { once: true });
        queue.add(start);
        next();
      });
    },
  };
}

export const codeSyntaxWorker = createSyntaxWorker();
