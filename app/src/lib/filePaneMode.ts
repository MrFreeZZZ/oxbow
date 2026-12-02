export type FilePaneMode = "both" | "files" | "diff";

export interface DiffPanesPref {
  fileListHidden: boolean;
  diffHidden: boolean;
}

export function diffPanesToMode({ fileListHidden, diffHidden }: DiffPanesPref): FilePaneMode {
  return fileListHidden ? "diff" : diffHidden ? "files" : "both";
}

export function diffPanesProblem(value: Record<string, unknown>): string | null {
  const keys = Object.keys(value);
  if (keys.some((key) => key !== "fileListHidden" && key !== "diffHidden")) {
    return "Expected only fileListHidden and diffHidden";
  }
  const { fileListHidden, diffHidden } = value;
  if (typeof fileListHidden !== "boolean" || typeof diffHidden !== "boolean") {
    return "Expected true or false for fileListHidden and diffHidden";
  }
  if (fileListHidden && diffHidden) return "Keep the file list or diff visible";
  return null;
}

export function toggleFilePane(mode: FilePaneMode, pane: "files" | "diff"): FilePaneMode {
  if (mode !== "both" && mode !== pane) return "both";
  return pane === "files" ? "diff" : "files";
}
