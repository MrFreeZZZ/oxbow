import { API, ModuleKind, ScriptTarget, type TranspileOptions } from "typescript/sync";

export { ModuleKind, ScriptTarget };

let api: API | undefined;

/** Compile the actual source fragments that tests run with their own dependencies. */
export function transpile(source: string, compilerOptions?: TranspileOptions["compilerOptions"]) {
  api ??= new API();
  return api.transpileModule(source, { compilerOptions }).outputText;
}
