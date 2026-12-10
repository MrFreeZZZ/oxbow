import { onMount } from "svelte";
import type { DiffLine } from "./types";

export type DiffTone = DiffLine["kind"] | "series" | "added-whole" | "removed-whole";

export const wholeDiffTone = (tone: DiffTone, whole: boolean): DiffTone =>
  !whole ? tone : tone === "added" ? "added-whole" : tone === "removed" ? "removed-whole" : tone;

export const diffInkRow = (tone: DiffTone) => `diff-row diff-row-${tone}`;

let bandUsers = 0;
let stopBandMeasurement: (() => void) | undefined;

function measureDiffBands() {
  const root = document.documentElement;
  const properties = ["--code-font", "--code-size", "--code-line"];
  let typography: string | undefined;
  function measure() {
    const next = properties.map(name => root.style.getPropertyValue(name)).join("\n");
    if (next === typography) return;
    typography = next;

    // An inline background uses the font box, which can differ from the line box.
    const probe = document.createElement("div");
    const text = document.createElement("span");
    probe.className = "diff-fragment-probe";
    text.textContent = "M";
    probe.append(text);
    document.body.append(probe);
    const line = probe.getBoundingClientRect();
    const ink = text.getBoundingClientRect();
    probe.remove();
    root.style.setProperty("--diff-band-top", `${ink.top - line.top}px`);
    root.style.setProperty("--diff-band-bottom", `${line.bottom - ink.bottom}px`);
  }
  const observer = new MutationObserver(measure);
  observer.observe(root, { attributes: true, attributeFilter: ["style"] });
  measure();
  return () => observer.disconnect();
}

export function trackDiffBands() {
  onMount(() => {
    if (bandUsers++ === 0) stopBandMeasurement = measureDiffBands();
    return () => {
      if (--bandUsers === 0) stopBandMeasurement?.();
    };
  });
}
