import theme from "material-icon-theme/dist/material-icons.json" with { type: "json" };

type Associations = Record<string, string>;

function match(base: Associations, light: Associations | undefined, name: string) {
  if (light && Object.hasOwn(light, name)) return light[name];
  if (Object.hasOwn(base, name)) return base[name];
}

function pathNames(path: string) {
  const parts = path.toLowerCase().split("/");
  return { name: parts.at(-1)!, qualified: parts.slice(-2).join("/") };
}

export function materialFileIcon(path: string, light: boolean): string {
  const { name, qualified } = pathNames(path);
  const overrides = light ? theme.light : undefined;
  const named = match(theme.fileNames, overrides?.fileNames, qualified)
    ?? match(theme.fileNames, overrides?.fileNames, name);
  if (named) return named;
  for (let dot = name.indexOf("."); dot >= 0; dot = name.indexOf(".", dot + 1)) {
    const extension = match(theme.fileExtensions, overrides?.fileExtensions, name.slice(dot + 1));
    if (extension) return extension;
  }
  return theme.file;
}

export function materialFolderIcon(path: string, open: boolean, light: boolean): string {
  const { name, qualified } = pathNames(path);
  function lookup(key: string) {
    if (!open) return match(theme.folderNames, light ? theme.light.folderNames : undefined, key);
    const expanded = match(theme.folderNamesExpanded, light ? theme.light.folderNamesExpanded : undefined, key);
    if (expanded) return expanded;
    const closed = match(theme.folderNames, undefined, key);
    return closed && closed + "-open";
  }
  return lookup(qualified) ?? lookup(name) ?? (open ? theme.folderExpanded : theme.folder);
}

const definitions: Record<string, { iconPath: string }> = theme.iconDefinitions;

export function materialIconSource(icon: string): string {
  return definitions[icon]?.iconPath.replace("./../icons/", "") ?? icon + ".svg";
}

/** Vite keeps only exceptions to the default SVG path and expanded folder naming rules. */
export function materialThemeForBuild() {
  const { file, folder, folderExpanded, fileNames, fileExtensions, folderNames, light } = theme;
  const expanded: Associations = theme.folderNamesExpanded;
  const closed: Associations = folderNames;
  const folderNamesExpanded = Object.fromEntries(Object.entries(expanded)
    .filter(([name, icon]) => icon !== closed[name] + "-open"));
  const iconDefinitions = Object.fromEntries(Object.entries(definitions)
    .filter(([icon, value]) => value.iconPath !== "./../icons/" + icon + ".svg"));
  return { file, folder, folderExpanded, fileNames, fileExtensions, folderNames, folderNamesExpanded, iconDefinitions,
    light: { fileNames: light.fileNames, fileExtensions: light.fileExtensions,
      folderNames: light.folderNames, folderNamesExpanded: light.folderNamesExpanded } };
}

/** Ship the path associations Oxbow uses in either theme. */
export function materialIconSources(): string[] {
  const maps = [theme, theme.light];
  const icons = new Set([theme.file, theme.folder, theme.folderExpanded]);
  for (const map of maps) {
    for (const key of ["fileNames", "fileExtensions", "folderNames", "folderNamesExpanded"] as const) {
      for (const icon of Object.values(map[key])) icons.add(icon);
    }
  }
  return [...new Set([...icons].map(materialIconSource))];
}
