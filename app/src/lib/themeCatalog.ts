import type { DiffSyntaxTheme, ExternalSyntaxTheme } from "./diffSyntaxThemes.ts";
import {
  builtinEntries, defaultCodeTheme, opaqueOver, resolveCodeTheme, sortedCodeThemes, type CodeTheme, type Look,
} from "./themes.ts";
import { pickWorkbenchColors, themeHex, type WorkbenchColors } from "./workbenchTheme.ts";

export type ThemeEntry = Readonly<{
  id: string;
  packageId: string;
  packageName?: string;
  publisher?: string;
  version?: string;
  license?: string;
  sample?: readonly (string | null)[];
  variantId: string;
  revision: string;
  name: string;
  look: Look;
  highContrast: boolean;
  source: "builtin" | "openvsx" | "vscode" | "vsix" | "file";
}>;

export type ThemeCatalog = Readonly<{ generation: number; installed: readonly ThemeEntry[] }>;

// Rust resolves includes and validates TextMate rules before sending this payload.
export type ThemePayload = {
  colors: WorkbenchColors;
  syntax: Pick<DiffSyntaxTheme, "settings" | "brackets"> & Partial<Pick<DiffSyntaxTheme, "fg" | "bg">>;
};

// Allocate once per import, including a standalone file. Updates reuse the stored key.
export const newPackageId = () => crypto.randomUUID();

export async function variantKey({ id, path, highContrast }: { id?: string; path: string; highContrast?: boolean }) {
  // Identity only. Rust separately verifies containment and resolves the source file.
  const parts: string[] = [];
  if (/^(?:[/\\]|[A-Za-z]:)/.test(path)) throw new Error("Expected a package-relative theme path");
  for (const part of path.split(/[/\\]/)) {
    if (!part || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (!parts.pop()) throw new Error("Theme path escapes its package");
  }
  if (!parts.length) throw new Error("Missing theme path");
  const identity = id ? `id:${id}` : `path:${parts.join("/")}`;
  const input = new TextEncoder().encode(highContrast ? "hc:" + identity : identity);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

const validKey = (key: string) => typeof key === "string" && /^[A-Za-z0-9_-]+$/.test(key);

export function themeId(packageId: string, variantId: string, look: Look) {
  if (!validKey(packageId) || !validKey(variantId) || (look !== "light" && look !== "dark")) {
    throw new Error("Invalid theme identity");
  }
  return `user/${packageId}/${variantId}/${look}`;
}

export function renderKey(entry: ThemeEntry) {
  if (entry.source === "builtin") return entry.id;
  return `user/${entry.packageId}/${entry.variantId}/${entry.revision}/${entry.look}`;
}

export function prepareTheme(entry: ThemeEntry, { colors, syntax }: ThemePayload): ExternalSyntaxTheme & { theme: CodeTheme } {
  const { id, name, look } = entry;
  const base = resolveCodeTheme(defaultCodeTheme(look), look).palette;
  const workbench = pickWorkbenchColors(colors);
  const bg = opaqueOver(workbench["editor.background"] ?? themeHex(syntax.bg), base.bg);
  const fg = themeHex(colors["editor.foreground"]) ?? themeHex(syntax.fg) ?? base.fg;
  const scopes = new Map<string, string>();
  for (const { scope, settings } of syntax.settings) {
    const color = themeHex(settings.foreground);
    if (!color) continue;
    for (const selector of Array.isArray(scope) ? scope : scope.split(",")) scopes.set(selector.trim(), color);
  }
  const [add, del] = [
    [workbench["gitDecoration.addedResourceForeground"], workbench["gitDecoration.deletedResourceForeground"]],
    [themeHex(colors["editorGutter.addedBackground"]), themeHex(colors["editorGutter.deletedBackground"])],
    [scopes.get("markup.inserted.diff"), scopes.get("markup.deleted.diff")],
    [scopes.get("markup.inserted"), scopes.get("markup.deleted")],
  ].find((pair): pair is [string, string] => !!pair[0] && !!pair[1]) ?? [base.add, base.del];

  const theme: CodeTheme = {
    id, name, look,
    workbench,
    palette: {
      bg, fg: opaqueOver(fg, bg),
      kw: scopes.get("keyword") ?? base.kw,
      str: scopes.get("string") ?? base.str,
      type: scopes.get("entity.name.type") ?? base.type,
      fn: scopes.get("entity.name.function") ?? base.fn,
      num: scopes.get("constant.numeric") ?? base.num,
      com: scopes.get("comment") ?? base.com,
      add: add.slice(0, 7), del: del.slice(0, 7),
    },
    diffLayers: {
      foreground: fg,
      addLine: themeHex(colors["diffEditor.insertedLineBackground"]),
      delLine: themeHex(colors["diffEditor.removedLineBackground"]),
      addBorder: themeHex(colors["diffEditor.insertedTextBorder"]),
      addWord: themeHex(colors["diffEditor.insertedTextBackground"]),
      delBorder: themeHex(colors["diffEditor.removedTextBorder"]),
      delWord: themeHex(colors["diffEditor.removedTextBackground"]),
      lineNumber: themeHex(colors["editorLineNumber.foreground"]),
    },
  };
  return { theme, key: renderKey(entry), syntax: { ...syntax, bg, fg } };
}

type LoadedTheme = { theme: CodeTheme; key: string; syntax?: DiffSyntaxTheme };

export function createThemeCatalog(read: (id: string, revision: string) => Promise<ThemePayload>) {
  const builtins = new Map(builtinEntries.map(entry => [entry.id, entry]));
  let snapshot: ThemeCatalog = { generation: -1, installed: [] };
  let byId = builtins;

  function update(next: ThemeCatalog) {
    if (next.generation <= snapshot.generation) return false;
    const entries = new Map(builtins);
    const variants = new Set<string>();
    for (const entry of next.installed) {
      const variant = `${entry.packageId}/${entry.variantId}`;
      if (entry.source === "builtin" || entry.id !== themeId(entry.packageId, entry.variantId, entry.look) ||
          !validKey(entry.revision) || variants.has(variant)) throw new Error("Invalid or duplicate installed theme");
      variants.add(variant);
      entries.set(entry.id, entry);
    }
    byId = entries;
    snapshot = next;
    return true;
  }

  async function loadTheme(id: string, revision: string): Promise<LoadedTheme> {
    const entry = byId.get(id);
    if (!entry || entry.revision !== revision) throw new Error("Theme revision unavailable");
    if (entry.source === "builtin") return { theme: resolveCodeTheme(id, entry.look), key: id };
    const payload = await read(id, revision);
    const current = byId.get(id);
    if (current?.revision !== revision) throw new Error("Theme revision changed during load");
    return prepareTheme(current, payload);
  }

  return {
    update, loadTheme,
    entries: () => sortedCodeThemes(snapshot),
    resolve: (id: string, fallback: Look) => byId.get(id) ?? builtins.get(defaultCodeTheme(fallback))!,
  };
}
