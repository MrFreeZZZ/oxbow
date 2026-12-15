import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "svelte/compiler";

const src = resolve(import.meta.dirname, "../src");
const roles = {
  ChangesCheckbox: "File selection", CollapseFilesButton: "Collapse files", DiffTools: "Diff actions",
  DiffView: "File diffs", FileFilter: "Filter files", FileLineCounts: "Added and removed lines",
  FileListMode: "List or tree", HistoryIcon: "File or folder icon", LucideIcon: "Action icon",
  Menu: "Context menu and submenus", PathName: "Truncated file path", SettingsRow: "Preference control",
  ConfirmSheet: "Action confirmation", TrustSheet: "Repository trust dialog",
};

// Inspect only matching components. Inline types give optionality even without default values.
function props(source) {
  const script = parse(source, { modern: true }).instance;
  const declarations = script?.content.body.flatMap(node => node.declarations ?? []) ?? [];
  const pattern = declarations.find(node => node.init?.callee?.name === "$props")?.id;
  if (!pattern) return "";
  const type = pattern.typeAnnotation?.typeAnnotation;
  const members = type?.members;
  if (!members) return source.slice(pattern.start, pattern.end).replace(/\s+/g, " ");
  return members.map(member => {
    const name = member.key?.name;
    const value = member.typeAnnotation?.typeAnnotation;
    const text = value ? source.slice(value.start, value.end).replace(/\s+/g, " ") : "";
    return name + (member.optional ? "?" : "") + (text ? ": " + text : "");
  }).join(", ");
}

export function catalog(term = "") {
  const names = readdirSync(join(src, "lib")).filter(file => file.endsWith(".svelte")).map(file => file.slice(0, -7));
  const query = term.toLowerCase().replace(/\.svelte$/, "");
  const exact = names.find(name => name.toLowerCase() === query);
  const matches = exact ? [exact] : names.filter(name => (name + " " + (roles[name] ?? "")).toLowerCase().includes(query));
  if (!matches.length) return "No matching components in app/src/lib";
  if (!query || matches.length > 6) return matches.join(" ");
  const screens = readdirSync(src, { recursive: true }).filter(file => file.endsWith(".svelte"));
  const sources = screens.map(file => [file, readFileSync(join(src, file), "utf8")]);
  return matches.map(name => {
    const file = join("lib", name + ".svelte");
    const definition = sources.find(([path]) => path === file)[1];
    const usage = new RegExp("<" + name + "(?=[\\s/]|>(?![();,]))");
    const example = sources.find(([path, code]) => path !== file && usage.test(code));
    const lines = [`@lib/${name}.svelte — ${roles[name] ?? name} (${props(definition)})`];
    if (example) {
      const [path, code] = example;
      const start = code.search(usage);
      const line = code.slice(0, start).split("\n").length;
      const tag = code.slice(start, start + 300).split(/(?<=\/>)/)[0].replace(/\s+/g, " ");
      lines.push(`  app/src/${path}:${line}  ${tag.length > 150 ? tag.slice(0, 149) + "…" : tag}`);
    }
    return lines.join("\n");
  }).join("\n");
}
