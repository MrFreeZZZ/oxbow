import ts from "typescript";

export const { ModuleKind, ScriptTarget } = ts;

/** Compile the actual source fragments that tests run with their own dependencies. */
export function transpile(source: string, compilerOptions?: ts.CompilerOptions) {
  return ts.transpileModule(source, { compilerOptions }).outputText;
}
