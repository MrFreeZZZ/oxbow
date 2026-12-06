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
  const base = open ? theme.folderNamesExpanded : theme.folderNames;
  const overrides = light ? (open ? theme.light.folderNamesExpanded : theme.light.folderNames) : undefined;
  return match(base, overrides, qualified) ?? match(base, overrides, name)
    ?? (open ? theme.folderExpanded : theme.folder);
}

const definitions: Record<string, { iconPath: string }> = theme.iconDefinitions;

export function materialIconSource(icon: string): string {
  return definitions[icon].iconPath.replace("./../icons/", "");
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
