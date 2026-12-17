// Custom commands use the same rows, menus and edit sheet as Branches › Prefixes.
import { confirm, type Request } from "./confirm.svelte";
import { api } from "./api";
import { shellSyntaxPath } from "./browseCodeSyntax";
import { menuIcons, type MenuEntry } from "./Menu.svelte";
import { prefs } from "./prefs.svelte";
import type { Row, Section } from "./settingsRows";
import { commandsProblem, type UserCommand } from "./userCommands";

const commands = () => prefs.get("oxbow.commands");
const saved = (list: UserCommand[]) => prefs.set("oxbow.commands", list.map((c) => ({ ...c })));
let commandSyntax: Promise<string> | undefined;

async function openCommand(draft: UserCommand, adding: boolean) {
  commandSyntax ??= api.userCommandShell().then(shellSyntaxPath, () => "");
  return confirm.run(commandRequest(draft, adding, await commandSyntax));
}

function commandRequest(draft: UserCommand, adding: boolean, codePath: string): Request {
  const again = (change: Partial<UserCommand>) => commandRequest({ ...draft, ...change }, adding, codePath);
  const item = { ...draft, name: draft.name.trim(), repository: draft.repository.trim() };
  const invalid = !item.name ? "Type a name" : !item.script.trim() ? "Type a script" : commandsProblem([item]);
  return {
    title: adding ? "Add a command" : `Edit ${commands().find((c) => c.id === draft.id)?.name ?? draft.name}`,
    body: ["Save a personal command for explicit runs from Commands or the Command Palette."],
    icon: "edit",
    button: adding ? "Add Command" : "Save",
    always: true,
    invalid,
    fields: [
      { label: "Name", text: { value: draft.name, placeholder: "Run tests", focus: true, edit: (name) => again({ name }) } },
      { label: "Script", text: { value: draft.script, placeholder: "cargo test", multiline: true, codePath, edit: (script) => again({ script }) }, note: 'Quote context variables: "$OXBOW_REPOSITORY", "$OXBOW_BRANCH", "$OXBOW_COMMIT".' },
      { label: "Repository", text: { value: draft.repository, placeholder: "All repositories", edit: (repository) => again({ repository }) }, note: "Leave empty for all repositories, or enter the exact repository root path." },
    ],
    note: "Runs in the repository root without checkout. Restricted mode blocks commands. Script changes have no Oxbow Undo.",
    status: "Saving the command…",
    local: {
      commands: [],
      run: async () => {
        const list = commands();
        if (!adding && !list.some((c) => c.id === item.id)) throw new Error("This command was removed. Add it again to keep your changes.");
        const next = adding ? [...list, item] : list.map((c) => c.id === item.id ? item : { ...c });
        const problem = commandsProblem(next);
        if (problem) throw new Error(problem);
        await prefs.save("oxbow.commands", next);
        return `Saved ${item.name}.`;
      },
    },
  };
}

function moved(list: UserCommand[], index: number, by: number): UserCommand[] {
  const next = list.map((c) => ({ ...c }));
  const [item] = next.splice(index, 1);
  next.splice(index + by, 0, item);
  return next;
}

function commandRows(): Row[] {
  const list = commands();
  return [
    ...list.map((c, i): Row => {
      const edit = () => openCommand({ ...c }, false);
      return {
        id: `command:${c.id}`,
        label: c.name,
        excerpt: true,
        sub: [c.script.replace(/\s+/g, " "), c.repository || "All repositories"].join(" · "),
        control: { type: "button", label: "Edit…", run: edit },
        more: () => {
          const entries: MenuEntry[] = [{ kind: "item", label: "Edit…", icon: menuIcons.edit, run: edit }];
          if (list.length > 1) entries.push({ kind: "sep" });
          if (i > 0) entries.push({ kind: "item", label: "Move Up", icon: menuIcons.up, run: () => saved(moved(commands(), i, -1)) });
          if (i < list.length - 1) entries.push({ kind: "item", label: "Move Down", icon: menuIcons.down, run: () => saved(moved(commands(), i, 1)) });
          entries.push({ kind: "sep" });
          entries.push({ kind: "item", label: "Remove Command", icon: menuIcons.drop, danger: true, run: () => saved(commands().filter((item) => item.id !== c.id)) });
          return entries;
        },
      };
    }),
    {
      id: "command:add",
      label: list.length ? "Add a command" : "No commands",
      sub: list.length ? undefined : "Keep your own test, build and other scripts here",
      control: { type: "button", label: "Add…", run: () => openCommand({ id: crypto.randomUUID(), name: "", script: "", repository: "" }, true) },
    },
  ];
}

export const commandsSection: Section = {
  id: "commands",
  label: "Custom Commands",
  groups: () => [{
    title: "Commands",
    setting: {
      kind: "prefGroup", keys: ["oxbow.commands"],
      resetWarning: "Your custom commands will be removed.",
    },
    rows: commandRows(),
    foot: "Run commands from the repository toolbar or the Command Palette. Assign keys in Keyboard Shortcuts. Output appears in the command window and Console; avoid secrets in scripts or output.",
  }],
};
