import type { RepoProject } from "./api";
import { REPOSITORY_TAB_TAGS } from "./repositoryTabTags.ts";

export interface OpenRepoProject extends RepoProject {
  collapsed: boolean;
}

export interface ProjectLayout {
  paths: string[];
  projects: OpenRepoProject[];
}

export function projectTextColor(hex: string): "#202124" | "#fff" {
  const linear = [1, 3, 5].map(index => {
    const value = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  // Chromium's white and Google Grey 900 have equal contrast at this luminance.
  return luminance < 0.211692036 ? "#fff" : "#202124";
}

export function projectForPath(projects: readonly OpenRepoProject[], path: string) {
  return projects.find(project => project.paths.includes(path));
}

export function visibleRepoTabs<T extends { repo: { canonicalPath: string } }>(tabs: readonly T[], projects: readonly OpenRepoProject[]) {
  return tabs.filter(tab => !projectForPath(projects, tab.repo.canonicalPath)?.collapsed);
}

export function readProjects(value: unknown): OpenRepoProject[] {
  if (!Array.isArray(value)) return [];
  const result: OpenRepoProject[] = [];
  for (const item of value) {
    if (typeof item?.id !== "string" || result.some(project => project.id === item.id)
      || typeof item.name !== "string" || typeof item.collapsed !== "boolean"
      || !REPOSITORY_TAB_TAGS.some(tag => tag.id === item.color)
      || !Array.isArray(item.paths) || !item.paths.every((path: unknown) => typeof path === "string")) continue;
    result.push(item);
  }
  return result;
}

/** Start a group at its first tab's slot and keep its members together. */
export function normalizeProjectLayout(paths: readonly string[], projects: readonly OpenRepoProject[], keepMemberOrder = false): ProjectLayout {
  const members = new Map<string, OpenRepoProject>();
  const known = new Set(paths);
  const kept: OpenRepoProject[] = [];
  for (const project of projects) {
    const remaining = [...new Set(project.paths)].filter(path => known.has(path) && !members.has(path));
    if (!remaining.length) continue;
    const entry = { ...project, paths: remaining };
    kept.push(entry);
    for (const path of remaining) members.set(path, entry);
  }
  if (!keepMemberOrder) {
    const order = new Map(paths.map((path, index) => [path, index]));
    for (const project of kept) project.paths.sort((a, b) => order.get(a)! - order.get(b)!);
  }
  const used = new Set<string>();
  const next = paths.flatMap(path => {
    const project = members.get(path);
    if (!project) return [path];
    if (used.has(project.id)) return [];
    used.add(project.id);
    return project.paths;
  });
  return { paths: next, projects: kept };
}

/** `before` identifies a tab after removing the dragged tab; null means append. */
export function moveProjectTab(layout: ProjectLayout, path: string, target: string | null, before: string | null): ProjectLayout {
  const destination = layout.projects.find(project => project.id === target);
  if (!layout.paths.includes(path) || (target !== null && !destination)) return layout;
  if (before === path && projectForPath(layout.projects, path)?.id === (target ?? undefined)) return layout;
  if (destination?.paths.length === 1 && destination.paths[0] === path && before === null) return layout;
  const paths = layout.paths.filter(item => item !== path);
  const projects = layout.projects.map(project => {
    const members = project.paths.filter(item => item !== path);
    return { ...project, paths: project.id === target ? [...members, path] : members };
  });
  const last = destination?.paths.filter(item => item !== path).at(-1);
  const index = before === null ? -1 : paths.indexOf(before);
  const at = before === path ? layout.paths.indexOf(path) : index >= 0 ? index : last ? paths.indexOf(last) + 1 : paths.length;
  paths.splice(at, 0, path);
  return normalizeProjectLayout(paths, projects);
}
