import { prepareTheme, themeId, type ThemeEntry, type ThemePayload } from "./themeCatalog.ts";
import type { ThemeSlot } from "./themePreview.svelte";
import { resolveCodeTheme, type Look } from "./themes.ts";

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

export function reimportKind(source: ThemeEntry["source"]) {
  if (source === "vscode") return "folder";
  if (source === "file" || source === "vsix") return source;
}

// A removed variant can still be reviewed. The preview does not select a replacement.
export function updatePreview(pkg: CandidatePackage, theme: ThemeEntry) {
  const rows = candidateRows([pkg]);
  return rows.find(t => t.variantId === theme.variantId && t.look === theme.look) ?? rows[0];
}

export type ThemeChange = {
  planId: string;
  previous: ThemeEntry[];
  entries: ThemeEntry[];
  removed: ThemeEntry[];
  added: ThemeEntry[];
  replacements: { slot: ThemeSlot; id: string; replacement: string }[];
};

const labels = { "oxbow.theme.manual": "Manual", "oxbow.theme.light": "Light", "oxbow.theme.dark": "Dark" };

export function changeRows(plan: ThemeChange) {
  const group = !plan.entries.length ? "Themes to remove"
    : plan.entries[0].source === "openvsx" ? "Themes to update" : "Themes to reimport";
  return [
    ...plan.removed.map(t => ({ group, name: t.name, words: true, meta: "Removed" })),
    ...plan.entries.map(t => {
      const previous = plan.previous.find(old => old.id === t.id);
      const renamed = previous && previous.name !== t.name;
      return { group, name: renamed ? previous.name + " → " + t.name : t.name, words: true,
        meta: previous ? "Updated" : "Added" };
    }),
    ...plan.replacements.map(({ slot, id, replacement }) => ({
      group: "Replacement themes", name: labels[slot], words: true, wrap: true,
      meta: (plan.removed.find(t => t.id === id)?.name ?? id) + " → " + resolveCodeTheme(replacement, "dark").name,
    })),
  ];
}
