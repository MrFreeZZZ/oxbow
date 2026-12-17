export type WasmEngine = "oniguruma" | "rust";
export type SyntaxEngine = "javascript" | WasmEngine;

const macWasm: WasmEngine = "rust";

export function diffWasmForBuild(platform: string, requested: string = macWasm): WasmEngine {
  return platform === "darwin" && requested === "rust" ? "rust" : "oniguruma";
}

export function chooseDiffEngine(language: string, mac: boolean, jsReady: boolean, wasmAvailable: boolean, wasm: WasmEngine = macWasm): SyntaxEngine {
  if (mac && !jsReady && wasmAvailable && (language === "javascript" || language === "typescript" || language === "svelte")) {
    return wasm;
  }
  return "javascript";
}
