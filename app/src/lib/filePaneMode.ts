export type FilePaneMode = "both" | "files" | "diff";

export function toggleFilePane(mode: FilePaneMode, pane: "files" | "diff"): FilePaneMode {
  if (mode !== "both" && mode !== pane) return "both";
  return pane === "files" ? "diff" : "files";
}
