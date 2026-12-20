import type { CiRef, WorkflowInput } from "./types.ts";

export type Variable = {key: string; value: string};
const bytes = (value: string) => new TextEncoder().encode(value).length;

export function validateVariables(rows: Variable[]) {
  const keys = new Set<string>();
  if (rows.length > 100) return "Use at most 100 variables.";
  for (const {key,value} of rows) {
    if (!/^[a-zA-Z0-9_]{1,255}$/.test(key)) return "Enter a key using letters, numbers or underscores.";
    if (keys.has(key)) return "Variable keys must be unique.";
    if (bytes(value)>65536) return "Variable values must be at most 65,536 bytes.";
    keys.add(key);
  }
  return "";
}

export function inputDefaults(schema: WorkflowInput[]) {
  return Object.fromEntries(schema.map(f=>[f.key,f.default ?? (f.kind === "boolean" ? "false" : "")]));
}

export function validateInputs(schema: WorkflowInput[], values: Record<string,string>) {
  if (schema.length > 25 || Object.keys(values).some(key=>!schema.some(f=>f.key===key))) return "Check the workflow inputs.";
  for (const field of schema) {
    const value = Object.hasOwn(values,field.key) ? values[field.key] : field.default ?? "";
    if (!value && !field.required) continue;
    if (!value) return "Complete the required inputs.";
    if (field.kind === "boolean" && !["true","false"].includes(value)) return "Choose a boolean value.";
    if (["choice","environment"].includes(field.kind) && !field.options.includes(value)) return "Choose an available option.";
    if (field.kind === "number" && (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(Number(value))))
      return "Enter a valid number.";
  }
  return bytes(JSON.stringify(values)) > 65535 ? "The workflow inputs are too large." : "";
}

export function refOptions(refs: CiRef[]) {
  const seen = new Set<string>(), ambiguous = new Set<string>();
  for (const ref of refs) {
    if (seen.has(ref.name)) ambiguous.add(ref.name);
    seen.add(ref.name);
  }
  return refs.map(ref=>({ref,off:ref.kind === "unknown" || ambiguous.has(ref.name)}));
}
