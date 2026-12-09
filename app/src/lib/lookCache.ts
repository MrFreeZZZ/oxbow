// Startup cache of the look-only settings (theme, appearance, branch palette, toast style, code fonts)
// so frame 0 renders with the user's saved choices while settings.json loads asynchronously.

export const LOOK_CACHE_KEY = "oxbow.lookCache";

export const LOOK_KEYS = [
  "oxbow.notifications.style",
  "oxbow.theme.detectSystem",
  "oxbow.theme.manual",
  "oxbow.theme.light",
  "oxbow.theme.dark",
  "oxbow.branchPalette",
  "oxbow.text.font",
  "oxbow.text.fontSize",
  "oxbow.text.lineHeight",
  "oxbow.text.tabWidth",
  "oxbow.console.font",
  "oxbow.console.fontSize",
  "oxbow.console.lineHeight",
] as const;

export type LookKey = (typeof LOOK_KEYS)[number];

/** Read cached look settings, dropping any missing, unknown, or invalid entries. */
export function readLookCache(
  valid: (key: LookKey, value: unknown) => boolean,
  storage: Pick<Storage, "getItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
): Partial<Record<LookKey, unknown>> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(LOOK_CACHE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    // Older builds cache a pair and an explicit mode, which can still paint the first frame.
    const pair = record["oxbow.theme"];
    const mode = record["oxbow.appearance"];
    if (typeof pair === "string") {
      record["oxbow.theme.light"] ??= `${pair}/light`;
      record["oxbow.theme.dark"] ??= `${pair}/dark`;
    }
    if (mode === "light" || mode === "dark") {
      record["oxbow.theme.detectSystem"] ??= false;
      record["oxbow.theme.manual"] ??= `${typeof pair === "string" ? pair : ""}/${mode}`;
    }
    const out: Partial<Record<LookKey, unknown>> = {};
    for (const key of LOOK_KEYS) {
      if (Object.hasOwn(record, key) && valid(key, record[key])) {
        out[key] = record[key];
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Persist the current look settings for instant application on the next window launch. */
export function writeLookCache(
  valueOf: (key: LookKey) => unknown,
  storage: Pick<Storage, "getItem" | "setItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
): void {
  if (!storage) return;
  const out: Partial<Record<LookKey, unknown>> = {};
  for (const key of LOOK_KEYS) {
    const value = valueOf(key);
    if (value !== undefined) out[key] = value;
  }
  try {
    const snapshot = JSON.stringify(out);
    if (storage.getItem(LOOK_CACHE_KEY) !== snapshot) storage.setItem(LOOK_CACHE_KEY, snapshot);
  } catch {
    // Ignore storage errors (private mode, quota); settings.json remains the source of truth.
  }
}
