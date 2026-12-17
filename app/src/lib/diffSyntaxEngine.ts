export type WasmEngine = "oniguruma" | "rust";
export type SyntaxEngine = "javascript" | WasmEngine;

export function chooseDiffEngine(language: string, mac: boolean, jsReady: boolean, wasmAvailable: boolean, wasm: WasmEngine = "oniguruma"): SyntaxEngine {
  if (mac && !jsReady && wasmAvailable && (language === "javascript" || language === "typescript" || language === "svelte")) {
    return wasm;
  }
  return "javascript";
}
