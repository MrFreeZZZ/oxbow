/** The sidebar and details panel are shared by every repository tab. */

export const DETAILS_PANEL_MIN = 320;
export const GRAPH_MIN = 360;
export const SIDEBAR_MAX = 400;

export const DETAILS_WIDTH_KEY = "oxbow.history.detailsWidth";
export const SIDEBAR_WIDTH_KEY = "oxbow.sidebar.width";
export const DETAILS_HIDDEN_KEY = "oxbow.history.detailsHidden";
export const CHANGES_EXPANDED_KEY = "oxbow.changes.expanded";

export interface DetailsChrome {
  panelWidth: number | null;
  sidebarWidth: number | null;
  detailsHidden: boolean;
  changesExpanded: boolean;
}

export function detailsChromeEqual(a: DetailsChrome, b: DetailsChrome): boolean {
  return a.panelWidth === b.panelWidth && a.sidebarWidth === b.sidebarWidth &&
    a.detailsHidden === b.detailsHidden && a.changesExpanded === b.changesExpanded;
}

export function clampSidebarWidth(width: number) {
  return Math.max(220, Math.min(SIDEBAR_MAX, Math.round(width)));
}

/** Apply one settings.json value. Other keys, and values of the wrong type, leave it as it is. */
export function applyDetailsChrome(chrome: DetailsChrome, key: string, value: unknown): DetailsChrome {
  if (key === SIDEBAR_WIDTH_KEY) {
    if (typeof value === "number" && Number.isFinite(value)) return { ...chrome, sidebarWidth: clampSidebarWidth(value) };
    if (value === null) return { ...chrome, sidebarWidth: null };
  }
  if (key === DETAILS_WIDTH_KEY) {
    if (typeof value === "number" && Number.isFinite(value)) return { ...chrome, panelWidth: Math.max(value, DETAILS_PANEL_MIN) };
    if (value === null) return { ...chrome, panelWidth: null };
  }
  if (key === DETAILS_HIDDEN_KEY && (typeof value === "boolean" || value === null)) {
    return { ...chrome, detailsHidden: value === true };
  }
  if (key === CHANGES_EXPANDED_KEY && (typeof value === "boolean" || value === null)) {
    return { ...chrome, changesExpanded: value === true };
  }
  return chrome;
}
