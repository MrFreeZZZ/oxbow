import type { MenuEntry } from "../Menu.svelte";
import type { RunSummary, CiTarget, CiJob, RunKey } from "./types";
export function ciPanels(compact: boolean, compactDetail: boolean, expanded: boolean) {
  const detail = compactDetail || expanded;
  return { list: !compact || !detail, detail: !compact || detail };
}

export type Popup = (anchor: HTMLElement, label: string, entries: MenuEntry[]) => void;
export type Navigation = {
  openHistory: (sha: string) => void;
  openReview: (number: string) => void;
  openSource: (path: string, line: number, sha: string) => void;
};
export function runUrl(target: CiTarget, run?: RunSummary) {
  if (target.provider === "github") return "https://github.com/" + target.path + "/actions" + (run ? "/runs/" + run.key.id : "");
  return (target.webUrl || "https://" + target.host + "/" + target.path) + "/-/pipelines" + (run ? "/" + run.key.id : "");
}
export type RunOperation = "new" | "cancelRun" | "rerunAll" | "rerunFailed" | "runAgain" | "rerunJob" | "cancelJob" | "playJob" | "playStage" | "approve" | "variables";
export type RequestAction = (op: RunOperation, key?: RunKey, jobs?: CiJob[]) => void;
