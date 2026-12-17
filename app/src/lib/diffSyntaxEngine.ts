export type SyntaxEngine = "javascript" | "oniguruma";

export function chooseDiffEngine(language: string, mac: boolean, jsReady: boolean, wasmAvailable: boolean): SyntaxEngine {
  if (mac && !jsReady && wasmAvailable && (language === "javascript" || language === "typescript" || language === "svelte")) {
    return "oniguruma";
  }
  return "javascript";
}
