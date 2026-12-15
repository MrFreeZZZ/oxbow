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

export type ImportKind = "vsix" | "file" | "vscode" | "folder";
export type ThemeListing = { title: string; packages: CandidatePackage[] };
export type ImportSummary = {
  name: string;
  inferred: boolean;
  entries: ThemeEntry[];
  warnings: string[];
  duplicate: ThemeEntry | null;
};

// Keep the full new manifest when leaving this package to preview another one.
export function refreshListing(listing: ThemeListing, summary: ImportSummary): ThemeListing {
  const { entries, name, warnings, inferred } = summary;
  const { packageId, packageName, publisher, version, license } = entries[0];
  const packages = listing.packages.map(pkg => pkg.key !== packageId ? pkg : {
    key: packageId, source: pkg.source, name, displayName: packageName ?? name, publisher, version, license, warnings,
    variants: entries.map(({ variantId, name, look, highContrast }) => ({ variantId, name, look, highContrast, inferred })),
  });
  return { ...listing, packages };
}

export function candidateRows(packages: readonly CandidatePackage[]): ThemeEntry[] {
  return packages.flatMap(pkg => pkg.variants.map(variant => ({
    ...variant, id: themeId(pkg.key, variant.variantId, variant.look), packageId: pkg.key,
    revision: pkg.key, source: pkg.source, packageName: pkg.displayName,
    publisher: pkg.publisher, version: pkg.version, license: pkg.license,
  })));
}
