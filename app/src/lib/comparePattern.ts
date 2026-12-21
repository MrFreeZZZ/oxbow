import type { RefMatch } from "./comparePattern.worker";

/** Delay startup during typing. Only the first outcome of a live request can publish. */
export function searchPattern(query: string, names: string[], publish: (result: RefMatch[] | null) => void) {
  let live = true;
  let worker: Worker | undefined;
  let timer = setTimeout(start, 120);

  function stop() {
    live = false;
    clearTimeout(timer);
    if (!worker) return;
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    worker.terminate();
  }

  function finish(result: RefMatch[] | null) {
    if (!live) return;
    stop();
    publish(result);
  }

  function start() {
    if (!live) return;
    try {
      worker = new Worker(new URL("./comparePattern.worker.ts", import.meta.url), { type: "module" });
      timer = setTimeout(() => finish(null), 1000);
      worker.onerror = worker.onmessageerror = () => finish(null);
      worker.onmessage = ({ data }: MessageEvent<RefMatch[]>) => finish(data);
      worker.postMessage({ query, names });
    } catch {
      finish(null);
    }
  }

  return stop;
}
