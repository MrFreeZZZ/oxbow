import { prepareTheme, themeId, type ThemeEntry, type ThemePayload } from "./themeCatalog.ts";
import type { Look } from "./themes.ts";

export type CandidateVariant = Readonly<{
  variantId: string;
  name: string;
  look: Look;
  highContrast: boolean;
  inferred: boolean;
}>;

export type CandidatePackage = Readonly<{
  key: string;
  source: Exclude<ThemeEntry["source"], "builtin">;
  name: string;
  displayName: string;
  publisher?: string;
  version?: string;
  license?: string;
  variants: readonly CandidateVariant[];
  warnings: readonly string[];
}>;

// The temporary key isolates previews from installed revisions and other inspections.
export function prepareImportedTheme(candidate: CandidatePackage, variantId: string, payload: ThemePayload) {
  const variant = candidate.variants.find(item => item.variantId === variantId);
  if (!variant) throw new Error("Theme variant unavailable");
  const { key, source } = candidate;
  return prepareTheme({
    ...variant, id: themeId(key, variantId, variant.look), packageId: key, revision: key, source,
  }, payload);
}
