import { API, ModuleKind, ScriptTarget, type TranspileOptions } from "typescript/sync";

export { ModuleKind, ScriptTarget };

/** Compile the actual source fragments that tests run with their own dependencies. */
export function transpile(source: string, compilerOptions?: TranspileOptions["compilerOptions"]) {
  using api = new API();
  return api.transpileModule(source, { compilerOptions }).outputText;
}
