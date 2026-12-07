import { syntaxLanguage, type SyntaxBlock, type SyntaxMessage, type SyntaxRequest } from "./browseCodeSyntax.ts";

const IDLE_MS = 30_000;
const WATCHDOG_MS = 3_000;

type ReadOptions = { signal: AbortSignal; budgetMs?: number; maxLine?: number; fromBlock?: number; resume?: number };

export function createSyntaxWorker(idleMs = IDLE_MS, watchdogMs = WATCHDOG_MS) {
  let worker: Worker | undefined;
  let requestId = 0;
  let active: (() => void) | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const queue = new Set<() => void>();

  function terminate() {
    clearTimeout(idle);
    worker?.terminate();
    worker = undefined;
  }

  function next() {
    if (active) return;
    const start = queue.values().next().value;
    if (start) {
      queue.delete(start);
      start();
    } else if (worker) {
      clearTimeout(idle);
      idle = setTimeout(terminate, idleMs);
    }
  }

  return {
    read(path: string, text: string, onBlock: (block: SyntaxBlock) => boolean | void, options: ReadOptions) {
      const { signal, budgetMs, maxLine, fromBlock, resume } = options;
      if (signal.aborted || !text || !syntaxLanguage(path)) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        let watchdog: ReturnType<typeof setTimeout> | undefined;
        const finish = (done: boolean) => {
          clearTimeout(deadline);
          clearTimeout(watchdog);
          signal.removeEventListener("abort", stop);
          if (active === stop) {
            active = undefined;
            if (worker) {
              worker.onmessage = null;
              worker.onerror = null;
              worker.onmessageerror = null;
            }
          }
          resolve(done);
          next();
        };
        const stop = () => {
          if (active === stop) {
            try {
              worker?.postMessage({ id: ++requestId, cancel: true } satisfies SyntaxRequest);
            } catch {
              terminate();
            }
          } else {
            queue.delete(start);
          }
          finish(false);
        };
        const failed = () => {
          terminate();
          finish(false);
        };
        const waitForProgress = () => {
          clearTimeout(watchdog);
          watchdog = setTimeout(failed, watchdogMs);
        };
        const start = () => {
          clearTimeout(idle);
          const id = ++requestId;
          active = stop;
          try {
            worker ??= new Worker(new URL("./browseCode.worker.ts", import.meta.url), { type: "module" });
            worker.onerror = failed;
            worker.onmessageerror = failed;
            worker.onmessage = ({ data }: MessageEvent<SyntaxMessage>) => {
              if (data.id !== id || active !== stop) return;
              if ("done" in data) finish(true);
              else if (onBlock(data) === false) stop();
              else waitForProgress();
            };
            worker.postMessage({ id, path, text, maxLine, fromBlock, resume } satisfies SyntaxRequest);
            waitForProgress();
            if (budgetMs !== undefined) deadline = setTimeout(stop, budgetMs);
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
