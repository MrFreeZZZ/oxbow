import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { defaultCodeTheme } from "@lib/themes";
import { sources } from "./fixtures.js";

const dark = new URLSearchParams(location.search).get("theme") === "dark";
let revision = 0;
const values = {
  "oxbow.theme.detectSystem": false,
  "oxbow.theme.manual": defaultCodeTheme(dark ? "dark" : "light"),
  "oxbow.diff.files": "expanded",
};

export const commands = {
  all_settings: () => ({ revision, values: { ...values }, problem: null }),
  set_setting({ key, value }) {
    if (value === null) delete values[key];
    else values[key] = value;
    return { revision: ++revision, secretRulesRevision: revision, secretPatternsProblem: null };
  },
  source_totals: ({ sources: list }) => list.map(source => sources.get(source.id)?.length ?? null),
  source_lines({ source, start, count }) {
    const lines = sources.get(source.id);
    if (!lines) throw Error("Unknown demo source");
    return { total: lines.length, lines: lines.slice(start - 1, start - 1 + count) };
  },
};

mockWindows("preview");
mockIPC((name, args) => {
  if (!Object.hasOwn(commands, name)) throw Error(`Missing preview command: ${name}`);
  return commands[name](args);
}, { shouldMockEvents: true });
