export const REPOSITORY_TAB_TAGS_GROUP = "repository-tab-tags";
export const REPOSITORY_IDENTITY_GROUP = "repository-identity";
export const UNDO_HISTORY_GROUP = "undo-history";
export type SettingsTarget = typeof UNDO_HISTORY_GROUP | "diff" | "commands" | "keys" | "updates" | typeof REPOSITORY_TAB_TAGS_GROUP | typeof REPOSITORY_IDENTITY_GROUP;
type Destination = { section: string; group?: string };

// Window startup and live navigation share the same destinations.
export function settingsSection(target: string): Destination | null {
  switch (target) {
    case "general":
    case "updates": return { section: "general" };
    case "diff": return { section: "diff", group: "text-filters" };
    case "commands": return { section: "commands" };
    case "keys": return { section: "keys" };
    case UNDO_HISTORY_GROUP: return { section: "safety", group: UNDO_HISTORY_GROUP };
    case REPOSITORY_IDENTITY_GROUP: return { section: "repo", group: REPOSITORY_IDENTITY_GROUP };
    case REPOSITORY_TAB_TAGS_GROUP: return { section: "theme", group: REPOSITORY_TAB_TAGS_GROUP };
    default: return null;
  }
}

export function settingsRoute(hash: string): Destination | null {
  if (hash === "#settings") return settingsSection("general");
  return hash.startsWith("#settings/") ? settingsSection(hash.slice("#settings/".length)) : null;
}
