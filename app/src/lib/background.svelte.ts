import { emit, listen } from "@tauri-apps/api/event";
import { isAbstractBackground, renderAbstractSvgUrl, resolveBackgroundSource } from "./abstractBackgrounds";
import { api } from "./api";
import { backgroundType, branchPhotoOpacity, type BackgroundKind } from "./background";
import { backgroundIntensity } from "./backgroundIntensity.svelte";
import { MAX_PIXELS, pictureSize, Urls, inTurn } from "./pictures";
import { effectiveCodeTheme, effectiveLook, prefs, windowPhoto } from "./prefs.svelte";

export const background = $state({ url: "", position: "50% 50%", kind: "none" as BackgroundKind, loading: false, problem: "" });
export const backgroundContext = $state({ repoPath: "", tagHex: null as string | null });
let started = false;
let revision = $state(0);

export function setBackgroundContext(repoPath: string, tagHex: string | null) {
  backgroundContext.repoPath = repoPath;
  backgroundContext.tagHex = tagHex;
}

type Status = { selection: string; decoded: boolean; loading: boolean; problem: string };
const identityOf = () => JSON.stringify([resolveBackgroundSource(prefs.get("oxbow.background.source")), prefs.get("oxbow.background.image")]);

export function retryBackground() {
  if (started) revision += 1;
  else void emit("background-retry").catch(() => {});
}

/** Settings observes the renderer's real decode result without owning another full bitmap. */
export function followBackgroundStatus() {
  let decoded = $state(false);
  const ready = listen<Status>("background-status", ({ payload }) => {
    if (payload.selection !== identityOf()) return;
    decoded = payload.decoded;
    background.loading = payload.loading;
    background.problem = payload.problem;
  });
  $effect(() => {
    const source = resolveBackgroundSource(prefs.get("oxbow.background.source"));
    identityOf();
    if (source === "custom") {
      decoded = false;
      background.kind = "custom";
      background.problem = "";
      void ready.then(() => emit("background-status-request")).catch(() => {});
    } else if (isAbstractBackground(source)) {
      decoded = true;
      background.kind = "abstract";
      background.loading = false;
      background.problem = "";
    } else {
      decoded = false;
      background.kind = "none";
      background.loading = false;
      background.problem = "";
    }
  });
  // Share the renderer's decode result, but use the local slider preview on each frame.
  $effect(() => {
    const source = resolveBackgroundSource(prefs.get("oxbow.background.source"));
    const kind: BackgroundKind = isAbstractBackground(source) ? "abstract" : source === "custom" ? "custom" : "none";
    windowPhoto.opacity = decoded
      ? branchPhotoOpacity(kind, backgroundIntensity.value ?? prefs.get("oxbow.background.intensity"), effectiveLook() === "dark")
      : 0;
  });
  $effect(() => () => { void ready.then((stop) => stop()).catch(() => {}); });
}

/** Only rendering windows own decoded images; a displayed Blob URL lives until replacement. */
export function followBackground() {
  if (started) return;
  started = true;
  let shownVersion = "";
  const publish = () => {
    void emit("background-status", { selection: identityOf(), decoded: !!background.url, loading: background.loading, problem: background.problem } satisfies Status).catch(() => {});
  };
  void listen("background-status-request", publish).catch(() => {});
  void listen("background-retry", () => { revision += 1; }).catch(() => {});
  window.addEventListener("focus", async () => {
    if (resolveBackgroundSource(prefs.get("oxbow.background.source")) !== "custom" || background.loading) return;
    const identity = identityOf();
    try {
      const version = await api.backgroundImageVersion();
      if (identity === identityOf() && version !== shownVersion) revision += 1;
    } catch {
      if (identity === identityOf()) revision += 1;
    }
  });
  $effect.root(() => {
    let shownSelection = "";
    let shownUrls: Urls | null = null;
    const release = () => { shownUrls?.close(); shownUrls = null; };
    $effect(() => { publish(); });
    const selection = $derived.by(() => {
      const source = resolveBackgroundSource(prefs.get("oxbow.background.source"));
      return JSON.stringify([
        source,
        source === "custom" ? prefs.get("oxbow.background.image") : "",
        source === "custom" && (prefs.pending("oxbow.background.source") || prefs.pending("oxbow.background.image")),
      ]);
    });
    $effect(() => {
      const [source, file, pending] = JSON.parse(selection) as ["none" | "custom" | ReturnType<typeof resolveBackgroundSource>, string, boolean];
      revision;
      if (isAbstractBackground(source)) {
        const theme = effectiveCodeTheme();
        const tagEcho = prefs.get("oxbow.background.tagEcho");
        const { url } = renderAbstractSvgUrl(source, {
          theme,
          tagHex: backgroundContext.tagHex,
          repoPath: backgroundContext.repoPath,
          tagEcho,
        });
        release();
        shownSelection = JSON.stringify([source, ""]);
        shownVersion = "";
        background.kind = "abstract";
        background.position = "50% 50%";
        background.problem = "";
        background.loading = false;
        background.url = url;
        return;
      }

      let gone = false;
      const urls = new Urls();
      const identity = JSON.stringify([source, file]);
      if (identity !== shownSelection) { background.url = ""; shownVersion = ""; release(); }
      shownSelection = identity;
      background.kind = source === "custom" ? "custom" : "none";
      background.problem = "";
      background.loading = source === "custom";
      if (source !== "custom" || pending) return;
      background.position = "50% 50%";
      let version = "";
      inTurn(async () => {
        if (!file) throw new Error("Choose a background image in Settings › Appearance.");
        version = await api.backgroundImageVersion();
        if (gone) return null;
        const data = await api.backgroundImage() as Uint8Array<ArrayBuffer>;
        if (gone) return null;
        const type = backgroundType(data, pictureSize(data), MAX_PIXELS);
        const url = urls.make(new Blob([data], { type }));
        const image = new Image();
        image.src = url;
        await image.decode();
        return url;
      }, () => gone).then((url) => {
        if (!gone) {
          release();
          shownUrls = urls;
          shownVersion = version;
          background.url = url ?? "";
          background.loading = false;
        }
      }, (err) => {
        urls.close();
        if (!gone) {
          release();
          shownVersion = "";
          background.url = "";
          background.loading = false;
          background.problem = `Couldn’t load the background image. ${String(err)}`;
        }
      });
      return () => { gone = true; if (shownUrls !== urls) urls.close(); };
    });
    $effect(() => () => release());
  });
}
